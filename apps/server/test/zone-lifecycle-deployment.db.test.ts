import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { sql } from "kysely";
import {
  runRuleExpiry,
  saveNetworkRead,
  sharedReadBudget,
  type DeploymentPrecheck,
} from "@nsgfw/db";
import { deploymentArm, type EnvironmentAccess } from "@nsgfw/azure";
import { anyAddress } from "@nsgfw/model";
import type { ZoneProposal } from "@nsgfw/model/inventory";
import type { RuleWorkspace } from "../../web/src/rule-api.js";
import { armDeploymentJobs } from "../src/arm-deployment.js";
import { deploymentFixture } from "../../../packages/azure/test/deployment-fixture.js";
import { fakeCredential } from "../../../packages/azure/test/inventory-fixture.js";
import {
  onboardingFixture,
  vnetId as onboardingVnetId,
} from "../../../e2e/onboarding-fixture.js";

// An external call is a test failure.
vi.mock("@nsgfw/azure", async (original) => ({
  ...(await original<typeof import("@nsgfw/azure")>()),
  armCredential() {
    throw new Error("Only the fixture credential is available.");
  },
}));
vi.mock("@nsgfw/git", () => ({}));

import {
  allowCommit,
  app,
  db,
  edit,
  options,
  origin,
  post,
  readyPreview,
  session,
  tenantId,
} from "./publication-fixture.js";

const access: EnvironmentAccess = {
  permissions: () =>
    Promise.resolve([
      {
        actions: ["*"],
        notActions: [],
        dataActions: [],
        notDataActions: [],
        conditional: false,
        flowTableCondition: false,
      },
    ]),
  groupInventory: vi.fn(),
  verifySubscription: vi.fn(),
};
interface SecurityRule {
  name: string;
  properties: Record<string, unknown>;
}
type Write = {
  name: string;
  kind: string;
  status: string;
  error: string | null;
};

/** One ARM Environment whose fake Azure holds the subnets blue and green. */
async function environment(policy?: DeploymentPrecheck) {
  const owner = await session(randomUUID());
  await allowCommit(owner);
  await sql`insert into instance_settings(tenant_id,overrides) values(${tenantId},'{"settleSeconds":1,"privateEndpointSettleSeconds":1}')
    on conflict(tenant_id) do update set overrides=instance_settings.overrides||excluded.overrides`.execute(
    db,
  );
  const id = randomUUID(),
    subscription = randomUUID();
  const own = (value: string) =>
    value.replaceAll("aaa00000-0000-4000-8000-000000000002", subscription);
  const observation = JSON.parse(
    own(JSON.stringify(onboardingFixture())),
  ) as ReturnType<typeof onboardingFixture>;
  const blue = own(onboardingVnetId) + "/subnets/blue",
    green = own(onboardingVnetId) + "/subnets/green";
  await db
    .insertInto("environment")
    .values({
      id,
      name: "Lifecycle",
      tenant_id: tenantId,
      scope: JSON.stringify({
        kind: "subscriptions",
        subscriptionIds: [subscription],
      }),
      deployment_mode: "ARM",
      nsg_pattern: "nsg-{subnet}",
      resource_group_pattern: "{vnetResourceGroup}",
      inventory: "verified",
      checked_at: new Date(),
      next_check_at: new Date(),
    })
    .execute();
  await db
    .insertInto("environment_member")
    .values({ environment_id: id, resource: "/subscriptions/" + subscription })
    .execute();
  await saveNetworkRead(db, id, 1, observation);
  const fake = deploymentFixture(blue);
  fake.resources.set(green, {
    id: green,
    etag: '"green"',
    properties: {
      addressPrefix: "10.26.3.0/24",
      privateEndpointNetworkPolicies: "Enabled",
      provisioningState: "Succeeded",
    },
  });
  fake.control.visible = true;
  fake.control.completed = true;
  const worker = armDeploymentJobs(
    db,
    tenantId,
    access,
    deploymentArm(fakeCredential, sharedReadBudget(db), fake.transport),
    policy,
  );
  const latest = async () =>
    (
      await sql<{
        version: number;
        status: string;
        error: string | null;
      }>`select version,status,error from arm_deployment where environment_id=${id} order by version desc limit 1`.execute(
        db,
      )
    ).rows[0];
  return {
    owner,
    id,
    blue,
    green,
    fake,
    observation,
    /** Deploys until the latest Deployment ends, without the waits between writes. */
    async deploy() {
      for (let i = 0; i < 100; i++) {
        await sql`delete from arm_write_budget`.execute(db);
        await sql`update arm_resource_write set due_at=clock_timestamp() where environment_id=${id} and status='pending'`.execute(
          db,
        );
        await worker.deploy(tenantId, id);
        const last = await latest();
        if (last && !["queued", "running", "waiting"].includes(last.status))
          break;
        await new Promise((r) => setTimeout(r, 300));
      }
      return latest();
    },
    async writes(version: number) {
      return (
        await sql<Write>`select split_part(resource_id,'/',9) as name,kind,status,error from arm_resource_write
          where environment_id=${id} and version=${version} order by resource_id`.execute(
          db,
        )
      ).rows;
    },
    async stage(subnet: string, name: string) {
      const params = new URLSearchParams({
        environmentId: id,
        subnetId: subnet,
      });
      const proposal = (
        await app.inject({
          url: "/api/zones/onboarding?" + params.toString(),
          cookies: owner,
        })
      ).json<ZoneProposal>();
      const workspace = (
        await app.inject({
          url: "/api/zones/onboarding",
          method: "POST",
          headers: { origin },
          cookies: owner,
          payload: {
            environmentId: id,
            subnetId: subnet,
            token: proposal.token,
            proposalKey: proposal.proposalKey,
            name,
            includeDns: false,
            egressPosture: "strict",
          },
        })
      ).json<RuleWorkspace>();
      const added = workspace.zones.find((z) => z.subnetId === subnet);
      if (!added || !workspace.changeSet)
        throw new Error("Onboarding did not create the Zone.");
      await readyPreview(owner);
      return {
        zoneId: added.id,
        nsg: added.managedNsgId,
        request: {
          revision: workspace.changeSet.revision,
          token: workspace.token,
          setId: workspace.changeSet.id,
          description: "Onboard " + name,
        },
      };
    },
  };
}
type Fixture = Awaited<ReturnType<typeof environment>>;
async function onboard(env: Fixture, subnet: string, name: string) {
  const zone = await env.stage(subnet, name);
  const committed = await post(app, env.owner, zone.request);
  expect(committed.statusCode, committed.body).toBe(201);
  expect(await env.deploy()).toMatchObject({ status: "deployed" });
  return zone;
}

/** An allow Rule from any into Blue and Green that is deployed, and its expiry. */
async function temporaryAccess(policy?: DeploymentPrecheck) {
  const env = await environment(policy);
  const blue = await onboard(env, env.blue, "Blue");
  const green = await onboard(env, env.green, "Green");
  const request = await edit(env.owner, "temporary", "Temporary", "create", {
    action: "allow",
    source: [anyAddress.id],
    destination: [blue.zoneId, green.zoneId],
    expiryDate: "2099-03-15",
  });
  expect((await post(app, env.owner, request)).statusCode).toBe(201);
  expect(await env.deploy()).toMatchObject({ version: 3, status: "deployed" });
  const rules = (nsg: string) =>
    env.fake.resources.get(nsg)?.properties.securityRules as SecurityRule[];
  const open = (nsg: string) =>
    rules(nsg).some(
      ({ properties: p }) =>
        p.access === "Allow" &&
        p.direction === "Inbound" &&
        p.sourceAddressPrefix === "*",
    );
  expect([open(blue.nsg), open(green.nsg)]).toEqual([true, true]);
  return {
    env,
    blue: blue.nsg,
    green: green.nsg,
    rules,
    open,
    expire: () =>
      runRuleExpiry(
        db,
        {
          tenantId,
          publicOrigin: origin,
          accessContact: options.accessContact,
          paths: [
            {
              source: { address: "10.26.2.17", managedNsgId: blue.nsg },
              destination: { address: "203.0.113.19" },
              protocol: "tcp",
              port: 443,
            },
          ],
        },
        new Date("2099-03-16T00:00:00Z"),
      ),
  };
}

it("closes an expired allow Rule on every NSG but the one with Drift", async () => {
  const { env, blue, green, rules, open, expire } = await temporaryAccess();
  const portal = {
    name: "Portal",
    properties: {
      priority: 4000,
      direction: "Inbound",
      access: "Deny",
      protocol: "Tcp",
      sourceAddressPrefix: "192.0.2.1/32",
      sourcePortRange: "*",
      destinationAddressPrefix: "*",
      destinationPortRange: "22",
    },
  };
  rules(blue).push(portal);
  await expire();
  expect(await env.deploy()).toEqual({
    version: 4,
    status: "failed",
    error: "Drift: " + blue,
  });
  expect(await env.writes(4)).toEqual([
    {
      name: "nsg-blue",
      kind: "updateNsg",
      status: "failed",
      error: "Drift: " + blue,
    },
    { name: "nsg-green", kind: "updateNsg", status: "confirmed", error: null },
  ]);
  expect(open(green)).toBe(false);
  // The hand edit stays for a person to decide.
  expect(rules(blue)).toContainEqual(portal);

  // The same Drift still stops the whole Deployment of a person's Commit.
  const sent = env.fake.writes.length;
  const human = await edit(env.owner, "person", "Person", "create", {
    action: "allow",
    source: [anyAddress.id],
    destination: [anyAddress.id],
  });
  expect((await post(app, env.owner, human)).statusCode).toBe(201);
  expect(await env.deploy()).toEqual({
    version: 5,
    status: "failed",
    error: "Drift: " + blue,
  });
  expect((await env.writes(5)).map((w) => w.status)).toEqual([
    "pending",
    "pending",
  ]);
  expect(env.fake.writes).toHaveLength(sent);
}, 90_000);

it("tries the writes of an expired allow Rule past a deny Policy finding", async () => {
  let deny = false;
  const { env, blue, green, open, expire } = await temporaryAccess(() =>
    Promise.resolve(deny ? "Azure Policy denies a planned write." : null),
  );
  deny = true;
  await expire();
  expect(await env.deploy()).toEqual({
    version: 4,
    status: "deployed",
    error: null,
  });
  expect([open(blue), open(green)]).toEqual([false, false]);
}, 90_000);

/** Deletes the subnet in Azure and stores the complete read that shows it. */
async function deleteSubnet(env: Fixture, subnet: string) {
  env.fake.resources.delete(subnet);
  await saveNetworkRead(db, env.id, 1, {
    ...env.observation,
    subnets: env.observation.subnets.filter((s) => s.id !== subnet),
  });
}

it("ends the Deployment of a healthy Zone as deployed while another Zone waits without its subnet", async () => {
  const env = await environment();
  const blue = await onboard(env, env.blue, "Blue");
  await deleteSubnet(env, env.blue);
  expect(
    (
      await sql`select zone,reason from inventory_zone_flag where environment_id=${env.id}`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ zone: blue.zoneId, reason: "subnetDeleted" }]);
  const green = await env.stage(env.green, "Green");
  expect((await post(app, env.owner, green.request)).statusCode).toBe(201);
  expect(await env.deploy()).toEqual({
    version: 2,
    status: "deployed",
    error: null,
  });
  // The flagged Zone keeps its Deployed state until a person resolves it.
  expect(
    (
      await sql<{
        id: string;
      }>`select resource_id id from deployed_state where environment_id=${env.id} order by 1`.execute(
        db,
      )
    ).rows.map((r) => r.id),
  ).toEqual([blue.nsg, green.nsg, env.blue, env.green].sort());
}, 60_000);

it.each([
  ["a complete read lacks its subnet", "deleted", true],
  ["the read after it was incomplete", "incomplete", false],
  ["its VNet moved", "moved", false],
  ["its subnet was created again", "recreated", false],
] as const)(
  "judges a Deployment next to a Retired NSG when %s",
  async (_, state, deployed) => {
    const env = await environment();
    const blue = await onboard(env, env.blue, "Blue");
    const green = await onboard(env, env.green, "Green");
    const restore = await app.inject({
      url: "/api/versions/0/restore",
      method: "POST",
      headers: { origin },
      cookies: env.owner,
      payload: { head: 2, zoneIds: [blue.zoneId] },
    });
    expect(restore.statusCode, restore.body).toBe(201);
    await readyPreview(env.owner);
    const removal = (
      await app.inject({
        url: "/api/change-sets/current/preview",
        cookies: env.owner,
      })
    ).json<{ setId: string; revision: number; token: string }>();
    const committed = await post(app, env.owner, {
      setId: removal.setId,
      revision: removal.revision,
      token: removal.token,
      description: "Remove Blue",
    });
    expect(committed.statusCode, committed.body).toBe(201);
    expect(await env.deploy()).toMatchObject({
      version: 3,
      status: "deployed",
    });

    const request = await edit(env.owner, "web", "Web", "create", {
      action: "allow",
      source: [anyAddress.id],
      destination: [green.zoneId],
    });
    expect((await post(app, env.owner, request)).statusCode).toBe(201);
    const subnet = env.fake.resources.get(env.blue);
    if (state === "moved")
      env.observation.managedNsgs = [
        {
          owner: "nsgfw",
          snapshot: {
            id: blue.nsg,
            name: "nsg-blue",
            subnetIds: [env.blue.replace("/spoke/", "/moved/")],
            nicIds: [],
            rules: [],
          },
        },
      ];
    await deleteSubnet(env, env.blue);
    if (state === "incomplete") await saveNetworkRead(db, env.id, 1, null);
    if (state === "recreated" && subnet)
      env.fake.resources.set(env.blue, {
        ...subnet,
        properties: { ...subnet.properties, networkSecurityGroup: null },
      });
    const error = env.blue + ": Drift";
    expect(await env.deploy()).toEqual({
      version: 4,
      status: deployed ? "deployed" : "failed",
      error: deployed ? null : error,
    });
    expect(await env.writes(4)).toMatchObject([
      { name: "nsg-green", kind: "updateNsg", status: "confirmed" },
    ]);
    expect(env.fake.resources.has(blue.nsg)).toBe(true);
  },
  60_000,
);
