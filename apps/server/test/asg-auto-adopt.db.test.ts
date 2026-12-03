import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { sql } from "kysely";
import {
  deliverDueAlerts,
  publishApprovedExpiries,
  saveNetworkRead,
  sharedReadBudget,
  submitPreparedExpiries,
  type CheckPlannedPolicies,
  type PrecheckResource,
} from "@nsgfw/db";
import {
  armMemberEvidence,
  azureEnvironmentAccess,
  azureRead,
  deploymentArm,
} from "@nsgfw/azure";
import {
  armSecurityRules,
  type DraftPreview,
  type PreviewSummary,
  type WriteState,
} from "@nsgfw/engine";
import type { Workload } from "@nsgfw/model";
import type { NetworkObservation } from "@nsgfw/model/inventory";
import {
  allowCommit,
  app,
  db,
  edit,
  envId,
  options,
  origin,
  post,
  readyPreview,
  restartServer,
  session,
  subscriptionId,
  tenantId,
  workspace,
  zone,
  type Cookies,
} from "./publication-fixture.js";
import {
  armStatusFixture,
  type ArmAnswer,
} from "../../../packages/azure/test/arm-status-fixture.js";
import { fakeCredential } from "../../../packages/azure/test/inventory-fixture.js";
import { deploymentFixture } from "../../../packages/azure/test/deployment-fixture.js";
import { driftFixture } from "../../../packages/azure/test/drift-fixture.js";
import {
  memberWriteKinds,
  seedAdoptedAsgs,
} from "../../../packages/db/src/deployment-members.js";
import { prepareEmergencyRevert } from "../../../packages/db/src/history-drafts.js";
import { armDeploymentJobs } from "../src/arm-deployment.js";
import { deploymentPrecheck } from "../src/deployment-precheck.js";
import { terraformGithubJobs } from "../src/terraform-github.js";
import { configureAlerts } from "./alert-fixture.js";
import { terraformGitFixture } from "./terraform-git-fixture.js";

const group = zone.vnetId.split("/providers/")[0] ?? "";
const memberVnet = zone.vnetId.replace(/estate$/, "members");
const appSubnet = memberVnet + "/subnets/app";
const provider = group + "/providers/microsoft.network";
const nicId = (name: string) => provider + "/networkinterfaces/" + name;
const asgId = (name: string) => provider + "/applicationsecuritygroups/" + name;
const vmId = group + "/providers/microsoft.compute/virtualmachines/app-vm";

function observed(): NetworkObservation {
  const subnet = {
    region: "eastus",
    privateEndpointNetworkPolicies: "Enabled" as const,
    privateEndpointIps: [],
    reasons: [],
  };
  return {
    workloadCatalogComplete: true,
    externalAsgs: [],
    dualStackAsgMembers: {},
    vnets: [
      {
        id: zone.vnetId,
        name: "estate",
        region: "eastus",
        addressSpaces: ["10.0.0.0/16"],
        peerings: [],
      },
      {
        id: memberVnet,
        name: "members",
        region: "eastus",
        addressSpaces: ["10.1.0.0/16"],
        peerings: [],
      },
    ],
    subnets: [
      {
        ...subnet,
        id: zone.subnetId,
        vnetId: zone.vnetId,
        name: "subnet-a",
        prefixes: [...zone.prefixes],
        nsgId: zone.managedNsgId,
      },
      {
        ...subnet,
        id: appSubnet,
        vnetId: memberVnet,
        name: "app",
        prefixes: ["10.1.1.0/24"],
        nsgId: null,
      },
    ],
    networkInterfaces: [
      nic("app-1", appSubnet, "10.1.1.10"),
      nic("app-2", appSubnet, "10.1.1.11"),
    ],
    privateEndpoints: [],
    privateEndpointSubnetIds: [],
  };
}
function nic(name: string, subnetId: string, address: string) {
  return {
    id: nicId(name),
    name,
    vmId,
    ipForwarding: false,
    privateEndpointId: null,
    ipConfigurations: [{ subnetId, address }],
  };
}

/** ARM GETs against a fake ARM that answers each resource as given. */
function armEvidence(answers: Record<string, ArmAnswer> = {}) {
  const arm = armStatusFixture(answers);
  return {
    gets: arm.gets,
    probe: (ids: string[]) =>
      armMemberEvidence(
        azureRead(fakeCredential, sharedReadBudget(db), arm.transport),
        ids,
      ),
  };
}
/** ARM GETs against a fake ARM that answers each named member with its status. */
const armProbe = (statuses: Record<string, number> = {}) =>
  armEvidence(
    Object.fromEntries(
      Object.entries(statuses).map(([name, status]) => [nicId(name), status]),
    ),
  );
const deleted = (...names: string[]) =>
  armProbe(Object.fromEntries(names.map((n) => [n, 404]))).probe;

/** The operator switch an InstanceAdmin's migration owner sets after the
 * last previous replica has drained. */
const enableAutoAdopt = () =>
  sql`update instance_commit_policy set asg_auto_adopt_enabled=true`.execute(
    db,
  );

async function writerEvidence() {
  await db
    .insertInto("permission_check")
    .values({
      environment_id: envId,
      scope: "/subscriptions/" + subscriptionId,
      role: "Writer",
      asg_writer: JSON.stringify({ missing: [], unverified: [] }),
      missing: [],
      unverified: [],
    })
    .execute();
}
const putObject = async (cookies: Cookies, object: Record<string, unknown>) =>
  app.inject({
    method: "PUT",
    url: "/api/objects/addresses/" + String(object.id),
    cookies,
    headers: { origin },
    payload: {
      token: (await workspace(cookies)).token,
      verb: "create",
      object,
    },
  });
const editObject = async (cookies: Cookies, object: Record<string, unknown>) =>
  app.inject({
    method: "PUT",
    url: "/api/objects/addresses/" + String(object.id),
    cookies,
    headers: { origin },
    payload: { token: (await workspace(cookies)).token, verb: "edit", object },
  });
async function setLevel(cookies: Cookies, level: string) {
  const changed = await app.inject({
    url: "/api/instance/approval",
    method: "PUT",
    cookies,
    headers: { origin },
    payload: { level },
  });
  expect(changed.statusCode).toBe(204);
}

/** Commits an ASG object whose members sit in another VNet, so the Zone's NSG
 * carries their IPs through the IP fallback. */
async function publishPayments(admin: Cookies, members = ["app-1", "app-2"]) {
  await saveNetworkRead(db, envId, 1, observed());
  await writerEvidence();
  const catalog = (
    await app.inject({ url: "/api/objects/workloads", cookies: admin })
  ).json<{ workload: Workload }[]>();
  const workloads = members.map((name) => {
    const found = catalog.find((c) => c.workload.name === name);
    if (!found) throw new Error("Missing workload " + name);
    return found.workload.id;
  });
  const created = await putObject(admin, {
    id: "payments",
    name: "Payments",
    kind: "managedAsg",
    workloads,
  });
  expect(created.statusCode, created.body).toBe(200);
  const draft = await edit(admin, "access", "Payments access", "create", {
    source: ["payments"],
    destination: [zone.id],
    action: "allow",
  });
  const committed = await post(app, admin, draft);
  expect(committed.statusCode, committed.body).toBe(201);
}

const openAdopts = async () =>
  (
    await sql<{
      id: string;
      adopt: Record<string, unknown>;
    }>`select id,inventory_adopt adopt from change_set s where inventory_adopt is not null and not discarded
      and not exists(select from version_commit where set_id=s.id) order by id`.execute(
      db,
    )
  ).rows;
const commitsOf = async (setId: string) =>
  (
    await sql<{
      actor: string;
    }>`select actor_id actor from version_commit where set_id=${setId}`.execute(
      db,
    )
  ).rows;
async function runToolCommits(setId: string) {
  await expect
    .poll(
      async () => {
        await submitPreparedExpiries(
          db,
          tenantId,
          options.checkPlannedPolicies,
          options.paths,
        );
        await publishApprovedExpiries(db, options, options.commitPrecheck);
        return commitsOf(setId);
      },
      { timeout: 30000 },
    )
    .toEqual([{ actor: "tool:inventory-adopt" }]);
}
async function waitForSubmission(setId: string) {
  await expect
    .poll(
      async () => {
        await submitPreparedExpiries(
          db,
          tenantId,
          options.checkPlannedPolicies,
          options.paths,
        );
        return (
          await sql<{
            pending: boolean;
          }>`select u.policy_pending pending from change_set_submission u join change_set s on s.id=u.set_id and s.revision=u.revision where s.id=${setId}`.execute(
            db,
          )
        ).rows;
      },
      { timeout: 30000 },
    )
    .toEqual([{ pending: false }]);
}
const latestNsgs = async () =>
  JSON.stringify(
    (
      await sql<{
        nsgs: unknown;
      }>`select nsgs from version_translation where version=(select max(number) from version_commit)`.execute(
        db,
      )
    ).rows,
  );
const paymentsMembers = async () =>
  (
    await sql<{
      workloads: Workload[];
    }>`select managed_asg->'workloads' workloads from rule_base_value where kind='managedAddress' and id='payments' and end_version is null`.execute(
      db,
    )
  ).rows[0]?.workloads ?? [];

it.each(["none", "approver", "four-eyes"])(
  "removes a deleted ASG member from its object without Approval at level %s",
  async (level) => {
    const admin = await session(randomUUID());
    await allowCommit(admin);
    await publishPayments(admin);
    expect(await latestNsgs()).toContain("10.1.1.10");
    await setLevel(admin, level);
    const network = observed();
    network.networkInterfaces = network.networkInterfaces.filter(
      (n) => n.name !== "app-1",
    );
    await saveNetworkRead(db, envId, 1, network, deleted("app-1"));
    const [adopt] = await openAdopts();
    if (!adopt) throw new Error("Missing member Adopt");
    expect(adopt.adopt).toMatchObject({
      automatic: true,
      environment: envId,
      facts: [{ kind: "member", id: nicId("app-1"), value: null }],
    });
    await runToolCommits(adopt.id);
    expect(
      (
        await sql`select from change_set_approval where set_id=${adopt.id}`.execute(
          db,
        )
      ).rows,
    ).toHaveLength(0);
    expect((await paymentsMembers()).map((w) => w.name)).toEqual(["app-2"]);
    const nsgs = await latestNsgs();
    expect(nsgs).not.toContain("10.1.1.10");
    expect(nsgs).toContain("10.1.1.11");
    await saveNetworkRead(db, envId, 1, network, deleted("app-1"));
    expect(await openAdopts()).toEqual([]);
  },
  60000,
);

it.each([
  [200, "Resource Graph omitted an existing network interface"],
  [403, "ARM refused the read"],
  [500, "ARM failed"],
  [undefined, "no ARM reader proved anything"],
])(
  "keeps a member that a Resource Graph read lacks unless ARM answers 404 (%s: %s)",
  async (status) => {
    const admin = await session(randomUUID());
    await allowCommit(admin);
    await publishPayments(admin);
    const network = observed();
    network.networkInterfaces = network.networkInterfaces.filter(
      (n) => n.name !== "app-1",
    );
    const arm = armProbe(status ? { "app-1": status } : {});
    await saveNetworkRead(
      db,
      envId,
      1,
      network,
      status ? arm.probe : undefined,
    );
    expect(arm.gets).toEqual(status ? [nicId("app-1").toLowerCase()] : []);
    expect(await openAdopts()).toEqual([]);
    expect((await paymentsMembers()).map((w) => w.name)).toEqual([
      "app-1",
      "app-2",
    ]);
    expect(await latestNsgs()).toContain("10.1.1.10");
    // A later read whose ARM GET answers 404 adopts the deletion.
    await saveNetworkRead(db, envId, 1, network, deleted("app-1"));
    const [adopt] = await openAdopts();
    expect(adopt?.adopt).toMatchObject({
      automatic: true,
      facts: [{ kind: "member", id: nicId("app-1"), value: null }],
    });
  },
  60000,
);

it("adopts a changed member IP on the NSG that uses the IP fallback without Approval", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  await publishPayments(admin);
  await setLevel(admin, "four-eyes");
  const network = observed();
  const moved = network.networkInterfaces.find((n) => n.name === "app-1");
  if (!moved?.ipConfigurations[0]) throw new Error("Missing fixture NIC");
  moved.ipConfigurations[0].address = "10.1.1.20";
  await saveNetworkRead(db, envId, 1, network);
  const [adopt] = await openAdopts();
  if (!adopt) throw new Error("Missing member Adopt");
  // The proposal is no adoption yet. The Commit of the tool records that.
  expect(
    (
      await sql`select reason from audit_entry where "setId"=${adopt.id} and action='prepareInventoryAdopt'`.execute(
        db,
      )
    ).rows,
  ).toEqual([
    { reason: "Observed ASG member changes proposed for automatic adoption" },
  ]);
  expect(adopt.adopt).toMatchObject({
    automatic: true,
    facts: [
      {
        kind: "member",
        id: nicId("app-1"),
        value: { addresses: [{ subnetId: appSubnet, address: "10.1.1.20" }] },
      },
    ],
  });
  await runToolCommits(adopt.id);
  const pinned = await paymentsMembers();
  expect(pinned.find((w) => w.name === "app-1")?.addresses).toEqual([
    { subnetId: appSubnet, address: "10.1.1.20" },
  ]);
  expect(pinned.find((w) => w.name === "app-1")?.managedAsgId).toBe(
    asgId("asg-payments-members"),
  );
  const nsgs = await latestNsgs();
  expect(nsgs).toContain("10.1.1.20");
  expect(nsgs).not.toContain("10.1.1.10");
}, 60000);

it("goes ahead of an Adopt that waits for Approval and leaves it open", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  await publishPayments(admin);
  await setLevel(admin, "approver");
  const widened = observed();
  const [zoneSubnet] = widened.subnets;
  if (!zoneSubnet) throw new Error("Missing fixture subnet");
  zoneSubnet.prefixes = ["10.0.0.0/23"];
  await saveNetworkRead(db, envId, 1, widened);
  const [waiting] = await openAdopts();
  if (!waiting) throw new Error("Missing inventory Adopt");
  expect(waiting.adopt.automatic).toBeUndefined();
  expect(waiting.adopt.closesOnly).toBeUndefined();
  const gone = structuredClone(widened);
  gone.networkInterfaces = gone.networkInterfaces.filter(
    (n) => n.name !== "app-1",
  );
  await saveNetworkRead(db, envId, 1, gone, deleted("app-1"));
  const adopts = await openAdopts();
  const member = adopts.find((a) => a.adopt.automatic);
  expect(adopts.map((a) => a.id)).toContain(waiting.id);
  if (!member) throw new Error("Missing member Adopt");
  await runToolCommits(member.id);
  await saveNetworkRead(db, envId, 1, gone, deleted("app-1"));
  const remaining = await openAdopts();
  expect(remaining.map((a) => a.id)).toEqual([waiting.id]);
  expect(await commitsOf(waiting.id)).toEqual([]);
}, 60000);

it("proposes the other changes for Approval once an automatic Adopt has stalled", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  await publishPayments(admin);
  await setLevel(admin, "approver");
  const network = observed();
  network.networkInterfaces = network.networkInterfaces.filter(
    (n) => n.name !== "app-1",
  );
  await saveNetworkRead(db, envId, 1, network, deleted("app-1"));
  const [automatic] = await openAdopts();
  if (!automatic) throw new Error("Missing member Adopt");
  expect(automatic.adopt.automatic).toBe(true);
  // The automatic Adopt hangs, for example on a tool path hold, while a
  // widened subnet waits behind it.
  const [zoneSubnet] = network.subnets;
  if (!zoneSubnet) throw new Error("Missing fixture subnet");
  zoneSubnet.prefixes = ["10.0.0.0/23"];
  await saveNetworkRead(db, envId, 1, network, deleted("app-1"));
  expect((await openAdopts()).map((a) => a.id)).toEqual([automatic.id]);
  await sql`update change_set_submission set submitted_at=clock_timestamp()-interval '61 minutes'
    where set_id=${automatic.id}`.execute(db);
  await saveNetworkRead(db, envId, 1, network, deleted("app-1"));
  const adopts = await openAdopts();
  expect(adopts.map((a) => a.id)).toContain(automatic.id);
  const waiting = adopts.find((a) => a.id !== automatic.id);
  if (!waiting) throw new Error("Missing Adopt for the other changes");
  expect(waiting.adopt.automatic).toBeUndefined();
  expect(waiting.adopt.closesOnly).toBeUndefined();
  const facts = JSON.stringify(waiting.adopt.facts);
  expect(facts).toContain("10.0.0.0/23");
  expect(facts).not.toContain('"kind":"member"');
  expect(
    (
      await sql`select current_adopt,fallback_adopt from inventory_poll where environment_id=${envId}`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ current_adopt: automatic.id, fallback_adopt: waiting.id }]);
  // A further poll keeps both. The automatic one still commits once it can,
  // and the other one waits for its Approval.
  await saveNetworkRead(db, envId, 1, network, deleted("app-1"));
  expect((await openAdopts()).map((a) => a.id).sort()).toEqual(
    [automatic.id, waiting.id].sort(),
  );
  await waitForSubmission(waiting.id);
  await runToolCommits(automatic.id);
  expect(await commitsOf(waiting.id)).toEqual([]);
}, 90000);

const aks = asgId("aks");
const nodeAddress = (name: string) =>
  ({ "node-1": "10.1.1.30", "node-2": "10.1.1.31", "node-3": "10.1.1.32" })[
    name
  ] ?? "";
function externalNetwork(members: string[]) {
  const network = observed();
  network.networkInterfaces.push(
    nic("node-1", appSubnet, "10.1.1.30"),
    nic("node-2", appSubnet, "10.1.1.31"),
    nic("node-3", appSubnet, "10.1.1.32"),
  );
  network.externalAsgs = [
    {
      id: aks,
      ipv6OnlyMemberIds: [],
      members: members.map((name) => ({
        id: nicId(name),
        addresses: [{ subnetId: appSubnet, address: nodeAddress(name) }],
      })),
    },
  ];
  return network;
}
async function publishNodes(
  admin: Cookies,
  automatic: boolean,
  members = ["node-1"],
  action: "allow" | "deny" = "allow",
) {
  await saveNetworkRead(db, envId, 1, externalNetwork(members));
  const created = await putObject(admin, {
    id: "aks",
    name: "AKS nodes",
    kind: "externalAsg",
    asgId: aks,
    ...(automatic && { adoptMemberChanges: true }),
  });
  expect(created.statusCode, created.body).toBe(200);
  const draft = await edit(admin, "nodes", "Nodes access", "create", {
    source: ["aks"],
    destination: [zone.id],
    action,
  });
  const committed = await post(app, admin, draft);
  expect(committed.statusCode, committed.body).toBe(201);
  for (const name of members)
    expect(await latestNsgs()).toContain(nodeAddress(name));
}

it.each([false, true])(
  "adopts a new External ASG member without Approval only when its object adopts automatically (%s)",
  async (automatic) => {
    const admin = await session(randomUUID());
    await allowCommit(admin);
    if (automatic) await enableAutoAdopt();
    await publishNodes(admin, automatic);
    await setLevel(admin, "approver");
    await saveNetworkRead(db, envId, 1, externalNetwork(["node-1", "node-2"]));
    const [adopt] = await openAdopts();
    if (!adopt) throw new Error("Missing External ASG Adopt");
    expect(adopt.adopt.automatic).toBe(automatic ? true : undefined);
    expect(adopt.adopt.closesOnly).toBeUndefined();
    if (automatic) {
      await runToolCommits(adopt.id);
      expect(await latestNsgs()).toContain("10.1.1.31");
    } else {
      await waitForSubmission(adopt.id);
      await publishApprovedExpiries(db, options, options.commitPrecheck);
      expect(await commitsOf(adopt.id)).toEqual([]);
      expect(await latestNsgs()).not.toContain("10.1.1.31");
    }
  },
  60000,
);

it("adopts an External ASG member change that only closes traffic without the switch", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  await saveNetworkRead(db, envId, 1, externalNetwork(["node-1", "node-2"]));
  const created = await putObject(admin, {
    id: "aks",
    name: "AKS nodes",
    kind: "externalAsg",
    asgId: aks,
  });
  expect(created.statusCode, created.body).toBe(200);
  const draft = await edit(admin, "nodes", "Nodes access", "create", {
    source: ["aks"],
    destination: [zone.id],
    action: "allow",
  });
  expect((await post(app, admin, draft)).statusCode).toBe(201);
  await setLevel(admin, "four-eyes");
  await saveNetworkRead(db, envId, 1, externalNetwork(["node-1"]));
  const [adopt] = await openAdopts();
  if (!adopt) throw new Error("Missing closing Adopt");
  expect(adopt.adopt).toMatchObject({ closesOnly: true });
  await runToolCommits(adopt.id);
  expect(await latestNsgs()).not.toContain("10.1.1.31");
}, 60000);

it("counts the Zones that hold an object's members when its switch for automatic adoption changes", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  await enableAutoAdopt();
  const network = observed();
  network.networkInterfaces.push(nic("edge-1", zone.subnetId, "10.0.0.10"));
  await saveNetworkRead(db, envId, 1, network);
  await writerEvidence();
  const catalog = (
    await app.inject({ url: "/api/objects/workloads", cookies: admin })
  ).json<{ workload: Workload }[]>();
  const edge = catalog.find((c) => c.workload.name === "edge-1")?.workload;
  if (!edge) throw new Error("Missing Zone workload");
  const object = {
    id: "edge-hosts",
    name: "Edge hosts",
    kind: "managedAsg",
    workloads: [edge.id],
  };
  expect((await putObject(admin, object)).statusCode).toBe(200);
  const draft = await edit(admin, "unrelated", "Unrelated", "create", {
    enabled: false,
  });
  expect((await post(app, admin, draft)).statusCode).toBe(201);
  const affected = async () => {
    await expect
      .poll(
        async () =>
          (
            await app.inject({
              url: "/api/change-sets/current/preview",
              cookies: admin,
            })
          ).json<{ summary: { status: string } | null }>().summary?.status,
        { timeout: 10000 },
      )
      .toBe("ready");
    return (
      await app.inject({
        url: "/api/change-sets/current/preview",
        cookies: admin,
      })
    ).json<{ affectedZoneIds: string[] | null }>().affectedZoneIds;
  };
  const pinned = (await workspace(admin)).objects.find(
    (o) => o.id === "edge-hosts",
  );
  if (!pinned || pinned.kind !== "managedAsg")
    throw new Error("Missing committed object");
  const renamed = await editObject(admin, { ...pinned, name: "Edge" });
  expect(renamed.statusCode, renamed.body).toBe(200);
  expect(await affected()).toEqual([]);
  const switched = await editObject(admin, {
    ...pinned,
    name: "Edge",
    adoptMemberChanges: true,
  });
  expect(switched.statusCode, switched.body).toBe(200);
  expect(await affected()).toEqual([zone.id]);
}, 60000);

it("adopts an existing ASG in place unless it holds a private endpoint or an IPv6 IP configuration", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  await enableAutoAdopt();
  const network = observed();
  const endpointNic = {
    ...nic("endpoint", appSubnet, "10.1.1.40"),
    privateEndpointId: provider + "/privateendpoints/db",
  };
  network.networkInterfaces.push(endpointNic);
  network.privateEndpoints.push({
    id: provider + "/privateendpoints/db",
    subnetId: appSubnet,
    networkInterfaceIds: [endpointNic.id],
  });
  network.privateEndpointSubnetIds.push(appSubnet);
  const member = (name: string, address: string, endpoint = false) => ({
    id: nicId(name),
    ...(endpoint && { privateEndpoint: true as const }),
    addresses: [{ subnetId: appSubnet, address }],
  });
  network.externalAsgs = [
    {
      id: asgId("legacy"),
      ipv6OnlyMemberIds: [],
      members: [member("app-1", "10.1.1.10")],
    },
    {
      id: asgId("endpoints"),
      ipv6OnlyMemberIds: [],
      members: [member("endpoint", "10.1.1.40", true)],
    },
    {
      id: asgId("dual"),
      ipv6OnlyMemberIds: [],
      members: [member("app-2", "10.1.1.11")],
    },
    {
      id: asgId("ipv6"),
      ipv6OnlyMemberIds: [nicId("app-2")],
      members: [member("app-1", "10.1.1.10")],
    },
    {
      id: asgId("tagged"),
      owner: randomUUID(),
      ipv6OnlyMemberIds: [],
      members: [member("app-2", "10.1.1.11")],
    },
  ];
  network.dualStackAsgMembers = { [asgId("dual")]: [nicId("app-2")] };
  await saveNetworkRead(db, envId, 1, network);
  await writerEvidence();
  const adopt = (id: string, name: string) =>
    putObject(admin, {
      id,
      name,
      kind: "managedAsg",
      workloads: [],
      adoptAsgId: asgId(name),
    });
  for (const [name, code] of [
    ["endpoints", "asgPrivateEndpoint"],
    ["dual", "asgIpv6Configuration"],
    ["ipv6", "asgIpv6Configuration"],
    ["tagged", "asgTagged"],
    ["missing", "unknownReference"],
  ] as const) {
    const refused = await adopt(name, name);
    expect(refused.statusCode, name).toBe(422);
    expect(refused.json()).toEqual({
      errors: [{ code, params: { path: ["adoptAsgId"] } }],
    });
  }
  const adopted = await adopt("legacy-hosts", "legacy");
  expect(adopted.statusCode, adopted.body).toBe(200);
  const object = (await workspace(admin)).objects.find(
    (o) => o.id === "legacy-hosts",
  );
  expect(object).toMatchObject({
    kind: "managedAsg",
    workloads: [{ id: nicId("app-1"), managedAsgId: asgId("legacy") }],
  });
  expect(JSON.stringify(object)).not.toContain("adoptAsgId");
  const draft = await edit(admin, "legacy", "Legacy access", "create", {
    source: ["legacy-hosts"],
    destination: [zone.id],
    action: "allow",
  });
  const committed = await post(app, admin, draft);
  expect(committed.statusCode, committed.body).toBe(201);
  expect(
    (await paymentsMembersOf("legacy-hosts")).map((w) => w.managedAsgId),
  ).toEqual([asgId("legacy")]);
}, 60000);

const paymentsMembersOf = async (id: string) =>
  (
    await sql<{
      workloads: Workload[];
    }>`select managed_asg->'workloads' workloads from rule_base_value where kind='managedAddress' and id=${id} and end_version is null`.execute(
      db,
    )
  ).rows[0]?.workloads ?? [];

it("keeps an older Preview worker and publisher away from a member Adopt", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  await publishPayments(admin);
  const network = observed();
  network.networkInterfaces = network.networkInterfaces.filter(
    (n) => n.name !== "app-1",
  );
  await saveNetworkRead(db, envId, 1, network, deleted("app-1"));
  const [adopt] = await openAdopts();
  if (!adopt) throw new Error("Missing member Adopt");
  // A 042 worker names every capability it has, but not this one.
  await expect(
    sql`insert into change_set_preview(set_id,revision,read_zone_operations,read_history_operations,read_import_operations,
      read_folder_operations,read_inventory_adopt,read_external_asgs,read_managed_asgs,result,summary)
      values(${adopt.id},99,true,true,true,true,true,true,true,'{}'::jsonb,'{}'::jsonb)`.execute(
      db,
    ),
  ).rejects.toThrow("ASG member adoption requires a capable Preview worker");
  await expect(
    db.transaction().execute(async (trx) => {
      await sql`select set_config('nsgfw.inventory_publication',${adopt.id},true),
        set_config('nsgfw.managed_asg_publication',${adopt.id},true)`.execute(
        trx,
      );
      await sql`insert into rule_base_version(number) values(99)`.execute(trx);
      await sql`insert into version_commit(number,set_id,revision,edit_token,actor_name,actor_id,description,ticket,engine_version,tool_path_review)
        values(99,${adopt.id},1,'legacy','Legacy','legacy','Legacy','','1.3.0','{}'::jsonb)`.execute(
        trx,
      );
    }),
  ).rejects.toThrow("ASG member adoption requires a capable Preview worker");
}, 60000);

it("refuses the switch for automatic adoption and adoption in place until the operator enables them", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  const network = externalNetwork(["node-1"]);
  network.externalAsgs?.push({
    id: asgId("legacy"),
    ipv6OnlyMemberIds: [],
    members: [
      {
        id: nicId("app-1"),
        addresses: [{ subnetId: appSubnet, address: "10.1.1.10" }],
      },
    ],
  });
  await saveNetworkRead(db, envId, 1, network);
  await writerEvidence();
  const nodes = {
    id: "aks",
    name: "AKS nodes",
    kind: "externalAsg",
    asgId: aks,
  };
  const adopt = {
    id: "legacy-hosts",
    name: "Legacy",
    kind: "managedAsg",
    workloads: [],
    adoptAsgId: asgId("legacy"),
  };
  for (const object of [{ ...nodes, adoptMemberChanges: true }, adopt]) {
    const refused = await putObject(admin, object);
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json()).toEqual({ code: "asgAutoAdoptDisabled" });
  }
  // Objects without either keep working while previous replicas drain.
  expect((await putObject(admin, nodes)).statusCode).toBe(200);
  expect((await workspace(admin)).asgAutoAdopt).toBe(false);
  await enableAutoAdopt();
  expect((await workspace(admin)).asgAutoAdopt).toBe(true);
  const switched = await editObject(admin, {
    ...nodes,
    adoptMemberChanges: true,
  });
  expect(switched.statusCode, switched.body).toBe(200);
  const adopted = await putObject(admin, adopt);
  expect(adopted.statusCode, adopted.body).toBe(200);
}, 60000);

const legacy = asgId("legacy");
/** An Object adopts the untagged ASG legacy, which holds app-1 and app-2, in
 * place. Before the Commit, app-2 leaves the Object and app-3 joins it, and
 * the given owner tags legacy. */
async function adoptLegacy(admin: Cookies, owner?: string) {
  await enableAutoAdopt();
  const settle = await app.inject({
    method: "PATCH",
    url: "/api/instance/settings",
    headers: { origin },
    cookies: admin,
    payload: { settleSeconds: 1 },
  });
  expect(settle.statusCode, settle.body).toBe(204);
  const network = observed();
  network.networkInterfaces.push(nic("app-3", appSubnet, "10.1.1.12"));
  network.externalAsgs = [
    {
      id: legacy,
      ipv6OnlyMemberIds: [],
      members: [
        ["app-1", "10.1.1.10"],
        ["app-2", "10.1.1.11"],
      ].map(([name, address]) => ({
        id: nicId(name ?? ""),
        addresses: [{ subnetId: appSubnet, address: address ?? "" }],
      })),
    },
  ];
  await saveNetworkRead(db, envId, 1, network);
  await writerEvidence();
  const adopted = await putObject(admin, {
    id: "legacy-hosts",
    name: "Legacy",
    kind: "managedAsg",
    workloads: [],
    adoptAsgId: legacy,
  });
  expect(adopted.statusCode, adopted.body).toBe(200);
  const changed = await editObject(admin, {
    id: "legacy-hosts",
    name: "Legacy",
    kind: "managedAsg",
    workloads: [nicId("app-1"), nicId("app-3")],
  });
  expect(changed.statusCode, changed.body).toBe(200);
  if (owner) {
    network.externalAsgs = network.externalAsgs.map((a) => ({ ...a, owner }));
    await saveNetworkRead(db, envId, 1, network);
  }
  return edit(admin, "legacy", "Legacy access", "create", {
    source: ["legacy-hosts"],
    destination: [zone.id],
    action: "allow",
  });
}

/** A fake ARM that holds the Zone's Deployed NSG, legacy untagged with app-1
 * and app-2, and app-3 outside it. */
async function legacyArm() {
  const fake = deploymentFixture(zone.subnetId);
  fake.control.visible = true;
  fake.control.synchronous = true;
  const { rows } = await sql<{
    value: WriteState["nsgs"][number];
  }>`select value from deployed_state where environment_id=${envId} and kind='nsg'`.execute(
    db,
  );
  const policy = rows[0]?.value;
  if (!policy) throw new Error("Missing deployed NSG");
  const baseline = {
    kind: "nsg",
    location: "eastus",
    rules: armSecurityRules(policy),
    tags: { "nsgfw-zone": zone.id },
    flushConnection: false,
  };
  await sql`update deployed_state set arm_state=${JSON.stringify(baseline)}::jsonb
    where environment_id=${envId} and kind='nsg'`.execute(db);
  fake.resources.set(zone.subnetId, {
    id: zone.subnetId,
    etag: '"subnet"',
    properties: {
      addressPrefix: zone.prefixes[0],
      networkSecurityGroup: { id: zone.managedNsgId },
      provisioningState: "Succeeded",
    },
  });
  fake.resources.set(zone.managedNsgId, {
    id: zone.managedNsgId,
    etag: '"before"',
    location: "eastus",
    tags: baseline.tags,
    properties: {
      securityRules: baseline.rules,
      provisioningState: "Succeeded",
      flushConnection: false,
    },
  });
  fake.resources.set(legacy, {
    id: legacy,
    etag: '"legacy"',
    location: "eastus",
    tags: { team: "legacy" },
    properties: { provisioningState: "Succeeded" },
  });
  for (const [name, address] of [
    ["app-1", "10.1.1.10"],
    ["app-2", "10.1.1.11"],
    ["app-3", "10.1.1.12"],
  ] as const)
    fake.resources.set(nicId(name), {
      id: nicId(name),
      etag: '"' + name + '"',
      location: "eastus",
      properties: {
        provisioningState: "Succeeded",
        ipConfigurations: [
          {
            name: "primary",
            properties: {
              privateIPAddress: address,
              privateIPAddressVersion: "IPv4",
              subnet: { id: appSubnet },
              applicationSecurityGroups:
                name === "app-3" ? [] : [{ id: legacy }],
            },
          },
        ],
      },
    });
  return fake;
}

async function deployLegacy(fake: ReturnType<typeof deploymentFixture>) {
  const budget = sharedReadBudget(db);
  const jobs = armDeploymentJobs(
    db,
    tenantId,
    azureEnvironmentAccess(
      tenantId,
      azureRead(fakeCredential, budget, driftFixture(zone.subnetId).transport),
    ),
    deploymentArm(fakeCredential, budget, fake.transport),
    options.commitPrecheck,
  );
  await expect
    .poll(
      async () => {
        await jobs.deploy(tenantId, envId);
        return (
          await sql<{
            status: string;
            error: string | null;
          }>`select status,error from arm_deployment where environment_id=${envId} order by version desc limit 1`.execute(
            db,
          )
        ).rows[0];
      },
      { timeout: 45000, interval: 100 },
    )
    .toEqual({ status: "deployed", error: null });
}

const deployedMembers = async () =>
  (
    await sql<{
      kind: string;
      id: string;
      asgs: string[] | null;
      tags: Record<string, string> | null;
    }>`select kind,lower(resource_id) id,value->'asgs' asgs,arm_state->'tags' tags from deployed_member order by kind,resource_id`.execute(
      db,
    )
  ).rows;

it("deploys an ASG adopted in place by writing its marker, without creating it or joining its members again", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  const draft = await adoptLegacy(admin);
  const committed = await post(app, admin, draft);
  expect(committed.statusCode, committed.body).toBe(201);
  // The Commit itself writes no Deployed state. The deployment worker seeds
  // the ASG and its current IPv4 members before it plans.
  expect(await deployedMembers()).toEqual([]);
  const fake = await legacyArm();
  await deployLegacy(fake);
  const writes = fake.history
    .filter((h) => h.method !== "GET")
    .map((h) => h.method + " " + h.id.toLowerCase());
  expect([...writes].sort()).toEqual(
    [
      "PUT " + legacy,
      "PUT " + nicId("app-2"),
      "PUT " + nicId("app-3"),
      "PUT " + zone.managedNsgId.toLowerCase(),
    ].sort(),
  );
  // The write kept the ASG and its other tags and added the marker.
  const asg = fake.resources.get(legacy);
  expect(asg?.tags?.team).toBe("legacy");
  expect(typeof asg?.tags?.["nsgfw-managed-by"]).toBe("string");
  const nicAsgs = (name: string) =>
    (
      fake.resources.get(nicId(name))?.properties.ipConfigurations as {
        properties: { applicationSecurityGroups: { id: string }[] };
      }[]
    ).flatMap((c) => c.properties.applicationSecurityGroups.map((g) => g.id));
  expect(nicAsgs("app-1")).toEqual([legacy]);
  expect(nicAsgs("app-2")).toEqual([]);
  expect(nicAsgs("app-3").map((id) => id.toLowerCase())).toEqual([legacy]);
  const [deployedAsg, ...deployedNics] = await deployedMembers();
  expect(deployedAsg).toMatchObject({ kind: "asg", id: legacy, asgs: null });
  expect(deployedAsg?.tags?.["nsgfw-managed-by"]).toBe(
    asg?.tags?.["nsgfw-managed-by"],
  );
  expect(deployedNics).toEqual([
    { kind: "nic", id: nicId("app-1"), asgs: [legacy], tags: null },
    { kind: "nic", id: nicId("app-2"), asgs: [], tags: null },
    { kind: "nic", id: nicId("app-3"), asgs: [legacy], tags: null },
  ]);
}, 90000);

it("previews and pre-checks an ASG adopted in place with the member writes its Deployment plans", async () => {
  const fake = await legacyArm();
  const checked: Parameters<CheckPlannedPolicies>[0][] = [];
  const committed: PrecheckResource[][] = [];
  const stage1 = deploymentPrecheck(
    deploymentArm(fakeCredential, sharedReadBudget(db), fake.transport),
  );
  await restartServer("app", {
    checkPlannedPolicies: (planned) => {
      checked.push(planned);
      return Promise.resolve({ blocked: false, findings: [] });
    },
    // Stage 1 compares the member writes with the live ASG and interfaces.
    commitPrecheck: (resources, context) => {
      committed.push(resources);
      return stage1(
        resources.filter((r) => memberWriteKinds.includes(r.kind)),
        context,
      );
    },
  });
  const admin = await session(randomUUID());
  await allowCommit(admin);
  const draft = await adoptLegacy(admin);
  const preview = (
    await app.inject({
      cookies: admin,
      url:
        "/api/change-sets/" +
        draft.setId +
        "/previews/" +
        String(draft.revision),
    })
  ).json<{ artifact: DraftPreview | null }>().artifact;
  if (preview?.status !== "ready") throw new Error("Expected a ready Preview");
  const memberIds = (ids: readonly { id: string; kind: string }[]) =>
    ids
      .filter((w) => memberWriteKinds.includes(w.kind))
      .map((w) => w.id.toLowerCase())
      .sort();
  // legacy only gets its marker. app-1 is a member already, app-2 leaves.
  expect(memberIds(preview.plan.writes)).toEqual(
    [
      "asg:" + legacy,
      "nic1:" + nicId("app-2"),
      "nic1:" + nicId("app-3"),
    ].sort(),
  );
  const summary = (
    await app.inject({
      url: "/api/change-sets/current/preview",
      cookies: admin,
    })
  ).json<{ summary: PreviewSummary }>().summary;
  expect(summary).toMatchObject({ status: "ready", writes: 4 });

  const policy = await app.inject({
    url:
      "/api/change-sets/" +
      draft.setId +
      "/previews/" +
      String(draft.revision) +
      "/policy-check",
    method: "POST",
    cookies: admin,
    headers: { origin },
  });
  expect(policy.statusCode, policy.body).toBe(200);
  expect(
    checked
      .flat()
      .filter((w) => memberWriteKinds.includes(w.kind))
      .map((w) => [w.kind, w.resourceId.toLowerCase()])
      .sort(),
  ).toEqual(
    [
      ["createAsg", legacy],
      ["updateNic", nicId("app-2")],
      ["updateNic", nicId("app-3")],
    ].sort(),
  );

  const commit = await post(app, admin, draft);
  expect(commit.statusCode, commit.body).toBe(201);
  // Only the published Version holds the neutral inventory with the Region
  // of the members' subnet. Without it, Stage 1 does not compare the location.
  const withoutLocation = (state: unknown) =>
    state && typeof state === "object"
      ? Object.fromEntries(
          Object.entries(state).filter(([field]) => field !== "location"),
        )
      : state;
  const stage1Writes = committed
    .flat()
    .filter((w) => memberWriteKinds.includes(w.kind))
    .map((w) => ({
      kind: w.kind,
      resourceId: w.resourceId.toLowerCase(),
      target: withoutLocation(w.target),
      previous: withoutLocation(w.previous),
    }))
    .sort((a, b) => a.resourceId.localeCompare(b.resourceId));
  expect(stage1Writes.find((w) => w.kind === "createAsg")).toEqual({
    kind: "createAsg",
    resourceId: legacy,
    target: {
      kind: "asg",
      tags: {
        "nsgfw-managed-by": expect.any(String) as string,
        "nsgfw-version": "1",
      },
    },
    previous: { kind: "asg", tags: { "nsgfw-managed-by": null } },
  });

  // The Deployment seeds legacy and plans the same member writes.
  await deployLegacy(fake);
  const { rows: planned } = await sql<{
    kind: string;
    resourceId: string;
    target: unknown;
    previous: unknown;
  }>`select kind,lower(resource_id) "resourceId",target,member_baseline previous from arm_resource_write
    where environment_id=${envId} and kind=any(${memberWriteKinds}::text[]) order by lower(resource_id)`.execute(
    db,
  );
  expect(
    planned.map((w) => ({
      ...w,
      target: withoutLocation(w.target),
      previous: withoutLocation(w.previous),
    })),
  ).toEqual(stage1Writes);
}, 90000);

it("creates an ASG adopted in place that someone tagged since, so Stage 1 reports Drift that needs a Handover", async () => {
  const fake = await legacyArm();
  const owner = randomUUID();
  const asg = fake.resources.get(legacy);
  if (!asg) throw new Error("Missing fake ASG");
  asg.tags = { ...asg.tags, "nsgfw-managed-by": owner };
  const stage1 = deploymentPrecheck(
    deploymentArm(fakeCredential, sharedReadBudget(db), fake.transport),
  );
  await restartServer("app", {
    commitPrecheck: (resources, context) =>
      stage1(
        resources.filter((r) => memberWriteKinds.includes(r.kind)),
        context,
      ),
  });
  const admin = await session(randomUUID());
  await allowCommit(admin);
  const draft = await adoptLegacy(admin, owner);
  const preview = (
    await app.inject({
      cookies: admin,
      url:
        "/api/change-sets/" +
        draft.setId +
        "/previews/" +
        String(draft.revision),
    })
  ).json<{ artifact: DraftPreview | null }>().artifact;
  if (preview?.status !== "ready") throw new Error("Expected a ready Preview");
  expect(
    preview.plan.writes
      .filter((w) => memberWriteKinds.includes(w.kind))
      .map((w) => w.id.toLowerCase())
      .sort(),
  ).toEqual(
    [
      "asg:" + legacy,
      "nic1:" + nicId("app-1"),
      "nic1:" + nicId("app-3"),
    ].sort(),
  );
  const commit = await post(app, admin, draft);
  expect(commit.statusCode, commit.body).toBe(409);
  expect(commit.json()).toEqual({
    reason: "precheckFailed",
    detail: "Drift: " + legacy,
  });
}, 90000);

/** A network interface as ARM returns it, with the ASGs on its IP configuration. */
const nicBody = (address: string, asgs: string[]) => ({
  body: {
    properties: {
      ipConfigurations: [
        {
          properties: {
            privateIPAddress: address,
            applicationSecurityGroups: asgs.map((id) => ({ id })),
          },
        },
      ],
    },
  },
});

it.each([
  ["no ARM proof", undefined, false],
  ["ARM shows it still in the ASG", nicBody("10.1.1.31", [aks]), false],
  ["ARM shows it without the ASG", nicBody("10.1.1.31", []), true],
  ["ARM shows it deleted", 404, true],
] as const)(
  "adopts a member that leaves an External ASG without Approval only once ARM proves it (%s)",
  async (_, answer, proven) => {
    const admin = await session(randomUUID());
    await allowCommit(admin);
    await enableAutoAdopt();
    await publishNodes(admin, true, ["node-1", "node-2"], "deny");
    await setLevel(admin, "approver");
    const arm = armEvidence(answer ? { [nicId("node-2")]: answer } : {});
    await saveNetworkRead(
      db,
      envId,
      1,
      externalNetwork(["node-1"]),
      answer ? arm.probe : undefined,
    );
    expect(arm.gets).toEqual(answer ? [nicId("node-2").toLowerCase()] : []);
    const [adopt] = await openAdopts();
    if (!adopt) throw new Error("Missing External ASG Adopt");
    expect(adopt.adopt.closesOnly).toBeUndefined();
    if (proven) {
      expect(adopt.adopt.automatic).toBe(true);
      await runToolCommits(adopt.id);
      expect(await latestNsgs()).not.toContain("10.1.1.31");
    } else {
      // Leaving a deny Rule opens traffic, so it waits for an approver.
      expect(adopt.adopt.automatic).toBeUndefined();
      await waitForSubmission(adopt.id);
      await publishApprovedExpiries(db, options, options.commitPrecheck);
      expect(await commitsOf(adopt.id)).toEqual([]);
      expect(await latestNsgs()).toContain("10.1.1.31");
    }
  },
  60000,
);

it("adopts a new External ASG member without Approval while a leave waits for its proof", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  await enableAutoAdopt();
  await publishNodes(admin, true, ["node-1", "node-2"], "deny");
  await setLevel(admin, "approver");
  await saveNetworkRead(db, envId, 1, externalNetwork(["node-1", "node-3"]));
  const [adopt] = await openAdopts();
  if (!adopt) throw new Error("Missing External ASG Adopt");
  expect(adopt.adopt.automatic).toBe(true);
  expect(JSON.stringify(adopt.adopt.facts)).toContain(
    nicId("node-2").toLowerCase(),
  );
  await runToolCommits(adopt.id);
  const nsgs = await latestNsgs();
  expect(nsgs).toContain("10.1.1.32");
  expect(nsgs).toContain("10.1.1.31");
  // The unproven leave then waits for an approver.
  await saveNetworkRead(db, envId, 1, externalNetwork(["node-1", "node-3"]));
  const [rest] = await openAdopts();
  expect(rest?.adopt.automatic).toBeUndefined();
  expect(rest?.adopt.closesOnly).toBeUndefined();
}, 90000);

it.each([
  ["no ARM proof", undefined],
  ["ARM answers ResourceNotFound", 404],
] as const)(
  "adopts a deleted External ASG without Approval only once ARM proves it (%s)",
  async (_, status) => {
    const admin = await session(randomUUID());
    await allowCommit(admin);
    await enableAutoAdopt();
    await publishNodes(admin, true, ["node-1"], "deny");
    await setLevel(admin, "approver");
    const network = externalNetwork([]);
    network.externalAsgs = [];
    const arm = armEvidence(status ? { [aks]: status } : {});
    await saveNetworkRead(db, envId, 1, network, arm.probe);
    expect(arm.gets).toEqual([aks.toLowerCase()]);
    const [adopt] = await openAdopts();
    if (!adopt) throw new Error("Missing External ASG Adopt");
    expect(adopt.adopt).toMatchObject({
      facts: [{ kind: "externalAsg", id: aks.toLowerCase(), value: null }],
    });
    expect(adopt.adopt.automatic).toBe(status ? true : undefined);
  },
  60000,
);

it("proposes the other changes for Approval once an automatic Adopt has been dismissed", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  await publishPayments(admin);
  await setLevel(admin, "approver");
  const network = observed();
  const moved = network.networkInterfaces.find((n) => n.name === "app-1");
  if (!moved?.ipConfigurations[0]) throw new Error("Missing fixture NIC");
  moved.ipConfigurations[0].address = "10.1.1.20";
  await saveNetworkRead(db, envId, 1, network);
  const [automatic] = await openAdopts();
  if (!automatic) throw new Error("Missing member Adopt");
  await waitForSubmission(automatic.id);
  const path = "/api/change-sets/" + automatic.id;
  const rejected = await app.inject({
    method: "POST",
    url: path + "/decision",
    headers: { origin },
    cookies: admin,
    payload: { decision: "reject", revision: 1, comment: "Not now" },
  });
  expect(rejected.statusCode, rejected.body).toBe(204);
  const { token } = (
    await app.inject({ url: "/api/change-sets?all=true", cookies: admin })
  ).json<{ token: string }>();
  const dismissed = await app.inject({
    method: "POST",
    url: path + "/dismiss",
    headers: { origin },
    cookies: admin,
    payload: { token, reason: "Keep the member" },
  });
  expect(dismissed.statusCode, dismissed.body).toBe(204);
  const [zoneSubnet] = network.subnets;
  if (!zoneSubnet) throw new Error("Missing fixture subnet");
  zoneSubnet.prefixes = ["10.0.0.0/23"];
  await saveNetworkRead(db, envId, 1, network);
  const [waiting, ...more] = await openAdopts();
  expect(more).toEqual([]);
  if (!waiting) throw new Error("Missing Adopt for the other changes");
  expect(waiting.adopt.automatic).toBeUndefined();
  const facts = JSON.stringify(waiting.adopt.facts);
  expect(facts).toContain("10.0.0.0/23");
  expect(facts).not.toContain('"kind":"member"');
}, 90000);

it("counts an automatic Adopt as stalled from the first one that newer observations replaced, and alerts once", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  await enableAutoAdopt();
  await configureAlerts(admin, { kind: "email", address: "ops@example.test" });
  await publishNodes(admin, true);
  await setLevel(admin, "approver");
  await saveNetworkRead(db, envId, 1, externalNetwork(["node-1", "node-2"]));
  const [first] = await openAdopts();
  if (!first) throw new Error("Missing automatic Adopt");
  expect(first.adopt.automatic).toBe(true);
  await sql`update change_set_submission set submitted_at=clock_timestamp()-interval '61 minutes'
    where set_id=${first.id}`.execute(db);
  // The ASG scales out again, and a widened subnet waits behind it.
  const scaled = externalNetwork(["node-1", "node-2", "node-3"]);
  const [zoneSubnet] = scaled.subnets;
  if (!zoneSubnet) throw new Error("Missing fixture subnet");
  zoneSubnet.prefixes = ["10.0.0.0/23"];
  await saveNetworkRead(db, envId, 1, scaled);
  const adopts = await openAdopts();
  const automatic = adopts.find((a) => a.adopt.automatic);
  const waiting = adopts.find((a) => !a.adopt.automatic);
  if (!automatic || !waiting) throw new Error("Missing Adopts");
  expect(automatic.id).not.toBe(first.id);
  expect(JSON.stringify(waiting.adopt.facts)).toContain("10.0.0.0/23");
  const alerts = async () =>
    (
      await sql<{
        subject: string;
      }>`select subject from alert_delivery where kind='waitingChangeSet' and tenant_id=${tenantId}
        and subject in (${first.id},${automatic.id})`.execute(db)
    ).rows;
  expect(await alerts()).toEqual([{ subject: automatic.id }]);
  await saveNetworkRead(db, envId, 1, scaled);
  expect(await alerts()).toEqual([{ subject: automatic.id }]);
  // operations-reference: "An automatic Adopt that has hung for an hour
  // alerts once as a waiting Change set." The queued alert must reach the
  // channel while that Adopt still hangs, not be cancelled as obsolete.
  const sent: string[] = [];
  await deliverDueAlerts(db, tenantId, (_channel, message) => {
    sent.push(message.subject);
    return Promise.resolve();
  });
  const [delivery] = (
    await sql<{
      status: string;
    }>`select status from alert_delivery where kind='waitingChangeSet' and subject=${automatic.id}`.execute(
      db,
    )
  ).rows;
  expect(delivery?.status).toBe("sent");
  expect(sent).toContain(automatic.id);
}, 90000);

it("holds back only the member change that closes a Tool path", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  await publishPayments(admin);
  const additions = [
    {
      source: { address: "10.1.1.10" },
      destination: { address: "10.0.0.4", managedNsgId: zone.managedNsgId },
      protocol: "tcp",
      port: 443,
    },
  ];
  await sql`insert into admin_tool_paths(tenant_id,revision,additions)
    values(${tenantId},1,${JSON.stringify(additions)}::jsonb)
    on conflict(tenant_id) do update set revision=excluded.revision,additions=excluded.additions`.execute(
    db,
  );
  await setLevel(admin, "approver");
  const network = observed();
  for (const [name, address] of [
    ["app-1", "10.1.1.20"],
    ["app-2", "10.1.1.21"],
  ] as const) {
    const config = network.networkInterfaces.find((n) => n.name === name)
      ?.ipConfigurations[0];
    if (!config) throw new Error("Missing fixture NIC");
    config.address = address;
  }
  await saveNetworkRead(db, envId, 1, network);
  const adopts = await openAdopts();
  const automatic = adopts.find((a) => a.adopt.automatic);
  const waiting = adopts.find((a) => !a.adopt.automatic);
  if (!automatic || !waiting) throw new Error("Missing Adopts");
  expect(automatic.adopt.facts).toEqual([
    {
      kind: "member",
      id: nicId("app-2").toLowerCase(),
      value: { addresses: [{ subnetId: appSubnet, address: "10.1.1.21" }] },
    },
  ]);
  expect(JSON.stringify(waiting.adopt.facts)).toContain("10.1.1.20");
  await runToolCommits(automatic.id);
  const nsgs = await latestNsgs();
  expect(nsgs).toContain("10.1.1.21");
  expect(nsgs).toContain("10.1.1.10");
  expect(await commitsOf(waiting.id)).toEqual([]);
}, 90000);

it("refuses adoption in place while the latest observation does not show dual-stack members", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  await enableAutoAdopt();
  const network = observed();
  delete network.dualStackAsgMembers;
  network.externalAsgs = [
    {
      id: asgId("legacy"),
      ipv6OnlyMemberIds: [],
      members: [
        {
          id: nicId("app-1"),
          addresses: [{ subnetId: appSubnet, address: "10.1.1.10" }],
        },
      ],
    },
  ];
  await saveNetworkRead(db, envId, 1, network);
  await writerEvidence();
  const refused = await putObject(admin, {
    id: "legacy-hosts",
    name: "Legacy",
    kind: "managedAsg",
    workloads: [],
    adoptAsgId: asgId("legacy"),
  });
  expect(refused.statusCode, refused.body).toBe(422);
  expect(refused.json()).toEqual({
    errors: [{ code: "asgIpv6Unverified", params: { path: ["adoptAsgId"] } }],
  });
}, 60000);

const latestVersion = async () =>
  (
    await sql<{
      number: number;
    }>`select max(number) as number from version_commit`.execute(db)
  ).rows[0]?.number ?? 0;
const deployedAsgs = async () =>
  (
    await sql<{
      id: string;
      tags: Record<string, unknown>;
    }>`select lower(resource_id) id,arm_state->'tags' tags from deployed_member where kind='asg' order by resource_id`.execute(
      db,
    )
  ).rows;

it("seeds only an ASG a pin marks as adopted in place, not an untagged one under the generated name", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  await publishPayments(admin);
  const [pin] = await paymentsMembers();
  if (!pin?.managedAsgId) throw new Error("Missing Managed ASG pin");
  // Someone creates the generated ASG before the first Deployment.
  const network = observed();
  network.externalAsgs = [
    {
      id: pin.managedAsgId,
      ipv6OnlyMemberIds: [],
      members: [
        {
          id: nicId("app-1"),
          addresses: [{ subnetId: appSubnet, address: "10.1.1.10" }],
        },
      ],
    },
  ];
  await saveNetworkRead(db, envId, 1, network);
  await seedAdoptedAsgs(db, tenantId, await latestVersion());
  expect(await deployedAsgs()).toEqual([]);
}, 60000);

it("seeds an ASG adopted in place expecting it untagged, under a lock on each member row", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  await enableAutoAdopt();
  const legacy = asgId("legacy");
  const network = observed();
  network.externalAsgs = [
    {
      id: legacy,
      ipv6OnlyMemberIds: [],
      members: [
        {
          id: nicId("app-1"),
          addresses: [{ subnetId: appSubnet, address: "10.1.1.10" }],
        },
      ],
    },
  ];
  await saveNetworkRead(db, envId, 1, network);
  await writerEvidence();
  const adopted = await putObject(admin, {
    id: "legacy-hosts",
    name: "Legacy",
    kind: "managedAsg",
    workloads: [],
    adoptAsgId: legacy,
  });
  expect(adopted.statusCode, adopted.body).toBe(200);
  const draft = await edit(admin, "legacy", "Legacy access", "create", {
    source: ["legacy-hosts"],
    destination: [zone.id],
    action: "allow",
  });
  expect((await post(app, admin, draft)).statusCode).toBe(201);
  // Member steps of another Deployment hold the network interface row.
  const row = {
    nicId: nicId("app-1").toLowerCase(),
    environmentId: envId,
    vnetId: memberVnet.toLowerCase(),
    ips: ["10.1.1.10"],
    asgs: [],
    region: "eastus",
  };
  await sql`insert into deployed_member(environment_id,kind,resource_id,value,arm_state,confirmed_at)
    values(${envId},'nic',${nicId("app-1")},${JSON.stringify(row)}::jsonb,
      ${JSON.stringify({ kind: "nic", asgs: [], managed: [] })}::jsonb,clock_timestamp())`.execute(
    db,
  );
  const version = await latestVersion();
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  let locked = () => {};
  const holding = new Promise<void>((resolve) => (locked = resolve));
  const holder = db.transaction().execute(async (trx) => {
    await sql`select from deployed_member where kind='nic' and lower(resource_id)=${row.nicId} for key share`.execute(
      trx,
    );
    locked();
    await released;
  });
  await holding;
  try {
    await expect(
      db.transaction().execute(async (trx) => {
        await sql`set local lock_timeout='300ms'`.execute(trx);
        await seedAdoptedAsgs(trx, tenantId, version);
      }),
    ).rejects.toThrow(/lock timeout/);
  } finally {
    release();
    await holder;
  }
  await seedAdoptedAsgs(db, tenantId, version);
  expect(await deployedAsgs()).toEqual([
    { id: legacy.toLowerCase(), tags: { "nsgfw-managed-by": null } },
  ]);
  expect(await paymentsMembersOf("legacy-hosts")).toMatchObject([
    { managedAsgId: legacy.toLowerCase(), adoptedInPlace: true },
  ]);
}, 60000);

const legacyMember = (name: string, address: string) => ({
  id: nicId(name),
  addresses: [{ subnetId: appSubnet, address }],
});
/** legacy is untagged and holds app-1, aks holds app-2. */
function pairNetwork(legacyMembers = [legacyMember("app-1", "10.1.1.10")]) {
  const network = observed();
  network.externalAsgs = [
    { id: legacy, ipv6OnlyMemberIds: [], members: legacyMembers },
    {
      id: aks,
      ipv6OnlyMemberIds: [],
      members: [legacyMember("app-2", "10.1.1.11")],
    },
  ];
  return network;
}
async function pairSetup() {
  await enableAutoAdopt();
  await saveNetworkRead(db, envId, 1, pairNetwork());
  await writerEvidence();
}
const adoptLegacyHosts = (cookies: Cookies) =>
  putObject(cookies, {
    id: "legacy-hosts",
    name: "Legacy hosts",
    kind: "managedAsg",
    workloads: [],
    adoptAsgId: legacy,
  });
const legacyExternal = {
  id: "legacy-ext",
  name: "Legacy external",
  kind: "externalAsg",
  asgId: legacy,
};
const pairRefusal = (path: string) => ({
  errors: [
    {
      code: "asgExternalAndManaged",
      params: {
        path: [path],
        value: legacy.toLowerCase(),
        objects: [
          { id: "legacy-ext", name: "Legacy external" },
          { id: "legacy-hosts", name: "Legacy hosts" },
        ],
      },
    },
  ],
});

it.each([
  "adoption first",
  "External ASG object first",
  "External ASG object edited onto it",
] as const)(
  "refuses an External ASG object and a Managed ASG on the same ASG in one draft and names both objects (%s)",
  async (order) => {
    const admin = await session(randomUUID());
    await pairSetup();
    if (order === "adoption first") {
      expect((await adoptLegacyHosts(admin)).statusCode).toBe(200);
      const refused = await putObject(admin, legacyExternal);
      expect(refused.statusCode, refused.body).toBe(422);
      expect(refused.json()).toEqual(pairRefusal("asgId"));
    } else if (order === "External ASG object first") {
      expect((await putObject(admin, legacyExternal)).statusCode).toBe(200);
      const refused = await adoptLegacyHosts(admin);
      expect(refused.statusCode, refused.body).toBe(422);
      expect(refused.json()).toEqual(pairRefusal("adoptAsgId"));
    } else {
      const other = { ...legacyExternal, asgId: aks };
      expect((await putObject(admin, other)).statusCode).toBe(200);
      expect((await adoptLegacyHosts(admin)).statusCode).toBe(200);
      const refused = await editObject(admin, legacyExternal);
      expect(refused.statusCode, refused.body).toBe(422);
      expect(refused.json()).toEqual(pairRefusal("asgId"));
    }
    const objects = (await workspace(admin)).objects.filter((o) =>
      ["legacy-ext", "legacy-hosts"].includes(o.id),
    );
    expect(
      objects.filter(
        (o) =>
          o.kind === "externalAsg" &&
          o.asgId.toLowerCase() === legacy.toLowerCase(),
      ).length + objects.filter((o) => o.kind === "managedAsg").length,
    ).toBe(1);
  },
  60000,
);

type ConflictReport = {
  revision: number;
  token: string;
  conflicts: { id: string; kind: string; entity_id: string; peer: string }[];
};
it("turns an External ASG object that meets an adoption of its ASG at rebase into an object conflict that names both objects", async () => {
  const author = await session(randomUUID());
  const other = await session(randomUUID());
  await allowCommit(other);
  await pairSetup();
  expect((await putObject(author, legacyExternal)).statusCode).toBe(200);
  expect((await adoptLegacyHosts(other)).statusCode).toBe(200);
  const hosts = await edit(other, "legacy", "Legacy access", "create", {
    source: ["legacy-hosts"],
    destination: [zone.id],
    action: "allow",
  });
  const committed = await post(app, other, hosts);
  expect(committed.statusCode, committed.body).toBe(201);
  const report = (
    await app.inject({
      url: "/api/change-sets/current/conflicts",
      cookies: author,
    })
  ).json<ConflictReport>();
  expect(report.conflicts).toMatchObject([
    { kind: "object", entity_id: "legacy-ext", peer: "legacy-hosts" },
  ]);
  const [conflict] = report.conflicts;
  if (!conflict) throw new Error("Missing conflict");
  const resolve = (choice: string, value?: unknown) =>
    app.inject({
      url: "/api/change-sets/current/conflicts/" + conflict.id,
      method: "POST",
      cookies: author,
      headers: { origin },
      payload: {
        revision: report.revision,
        token: report.token,
        choice,
        ...(value !== undefined && { value }),
      },
    });
  for (const refused of [
    await resolve("ours"),
    await resolve("edit", { ...legacyExternal, name: "Legacy external" }),
  ]) {
    expect(refused.statusCode, refused.body).toBe(422);
    expect(refused.json()).toEqual(pairRefusal("asgId"));
  }
  const taken = await resolve("theirs");
  expect(taken.statusCode, taken.body).toBe(204);
  expect((await workspace(author)).objects.map((o) => o.id)).not.toContain(
    "legacy-ext",
  );
}, 60000);

it("keeps a Rule base that already holds both valid, reports the pair in Health and pauses the automatic adoption of its External ASG", async () => {
  const author = await session(randomUUID());
  const other = await session(randomUUID());
  await allowCommit(author);
  await allowCommit(other);
  await pairSetup();
  const external = { ...legacyExternal, adoptMemberChanges: true };
  expect((await putObject(author, external)).statusCode).toBe(200);
  expect((await adoptLegacyHosts(other)).statusCode).toBe(200);
  const hosts = await edit(other, "legacy", "Legacy access", "create", {
    source: ["legacy-hosts"],
    destination: [zone.id],
    action: "allow",
  });
  expect((await post(app, other, hosts)).statusCode).toBe(201);
  // A Rule base from before the check: nothing flagged the pair.
  await sql`delete from rebase_conflict`.execute(db);
  const access = await edit(author, "ext", "External access", "create", {
    source: ["legacy-ext"],
    destination: [zone.id],
    action: "allow",
  });
  const committed = await post(app, author, access);
  expect(committed.statusCode, committed.body).toBe(201);

  const health = await app.inject({
    url: "/api/health/readiness",
    cookies: author,
  });
  expect(health.json()).toMatchObject({
    asgPairs: [
      {
        asgId: legacy.toLowerCase(),
        external: [{ id: "legacy-ext", name: "Legacy external" }],
        managed: [{ id: "legacy-hosts", name: "Legacy hosts" }],
      },
    ],
  });
  // Other edits go on, and so do edits of either Object that keep the pair
  // as it is. An Object that joins the pair does not.
  const unrelated = await putObject(author, {
    id: "web",
    name: "Web",
    kind: "ip",
    address: "10.0.0.9",
  });
  expect(unrelated.statusCode, unrelated.body).toBe(200);
  const renamed = await editObject(author, { ...external, name: "Renamed" });
  expect(renamed.statusCode, renamed.body).toBe(200);
  const manual = await editObject(author, {
    ...legacyExternal,
    name: "Renamed",
  });
  expect(manual.statusCode, manual.body).toBe(200);
  const pinned = (await workspace(author)).objects.find(
    (o) => o.id === "legacy-hosts",
  );
  const hostsRenamed = await editObject(author, {
    ...pinned,
    name: "Hosts renamed",
  });
  expect(hostsRenamed.statusCode, hostsRenamed.body).toBe(200);
  const joined = await putObject(author, {
    ...legacyExternal,
    id: "legacy-ext-2",
    name: "Second external",
  });
  expect(joined.statusCode, joined.body).toBe(422);
  expect(joined.json()).toEqual({
    errors: [
      {
        code: "asgExternalAndManaged",
        params: {
          path: ["asgId"],
          value: legacy.toLowerCase(),
          objects: [
            { id: "legacy-ext", name: "Renamed" },
            { id: "legacy-ext-2", name: "Second external" },
            { id: "legacy-hosts", name: "Hosts renamed" },
          ],
        },
      },
    ],
  });

  // app-2 joins legacy in Azure. The External ASG object adopts member
  // changes, but for this ASG the change waits for Approval.
  await saveNetworkRead(
    db,
    envId,
    1,
    pairNetwork([
      legacyMember("app-1", "10.1.1.10"),
      legacyMember("app-2", "10.1.1.11"),
    ]),
  );
  const [adopt] = await openAdopts();
  if (!adopt) throw new Error("Missing External ASG Adopt");
  expect(adopt.adopt.automatic).toBeUndefined();
}, 90000);

const headVersion = async () =>
  (
    await sql<{
      number: number;
    }>`select max(number) number from version_commit`.execute(db)
  ).rows[0]?.number ?? 0;
async function commitDraft(cookies: Cookies, description: string) {
  await readyPreview(cookies);
  const { changeSet, token } = await workspace(cookies);
  if (!changeSet) throw new Error("Missing draft");
  const committed = await post(app, cookies, {
    setId: changeSet.id,
    revision: changeSet.revision,
    token,
    description,
    ticket: "NET-4",
  });
  expect(committed.statusCode, committed.body).toBe(201);
  return headVersion();
}
async function history(
  cookies: Cookies,
  version: number,
  action: "restore" | "revert",
) {
  const url = "/api/versions/" + String(version) + "/" + action;
  const plan = await app.inject({ url, cookies });
  expect(plan.statusCode, plan.body).toBe(200);
  return app.inject({
    url,
    method: "POST",
    cookies,
    headers: { origin },
    payload: { head: plan.json<{ head: number }>().head, zoneIds: [] },
  });
}
/** A Rule base from before the check holds legacy-ext and legacy-hosts on
 * legacy; the Version it returns moves legacy-ext onto aks. */
async function legacyPairMoved(author: Cookies, other: Cookies) {
  await allowCommit(author);
  await allowCommit(other);
  await pairSetup();
  expect((await putObject(author, legacyExternal)).statusCode).toBe(200);
  expect((await adoptLegacyHosts(other)).statusCode).toBe(200);
  const hosts = await edit(other, "legacy", "Legacy access", "create", {
    source: ["legacy-hosts"],
    destination: [zone.id],
    action: "allow",
  });
  expect((await post(app, other, hosts)).statusCode).toBe(201);
  await sql`delete from rebase_conflict`.execute(db);
  const paired = await commitDraft(author, "Pair");
  expect(
    (await editObject(author, { ...legacyExternal, asgId: aks })).statusCode,
  ).toBe(200);
  return { paired, moved: await commitDraft(author, "Move") };
}

it("refuses a Revert that brings an External ASG object back onto an ASG that a Managed ASG adopted since, naming both objects", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  await pairSetup();
  expect((await putObject(admin, legacyExternal)).statusCode).toBe(200);
  await commitDraft(admin, "External");
  expect(
    (await editObject(admin, { ...legacyExternal, asgId: aks })).statusCode,
  ).toBe(200);
  const moved = await commitDraft(admin, "Move");
  expect((await adoptLegacyHosts(admin)).statusCode).toBe(200);
  await commitDraft(admin, "Adopt");
  const refused = await history(admin, moved, "revert");
  expect(refused.statusCode, refused.body).toBe(422);
  expect(refused.json()).toEqual(pairRefusal("asgId"));
  expect((await workspace(admin)).changeSet).toBeFalsy();
}, 90000);

it("refuses a Restore of a Version that held an External ASG object and a Managed ASG on the same ASG, naming both objects", async () => {
  const author = await session(randomUUID());
  const other = await session(randomUUID());
  const { paired } = await legacyPairMoved(author, other);
  const refused = await history(author, paired, "restore");
  expect(refused.statusCode, refused.body).toBe(422);
  expect(refused.json()).toEqual(pairRefusal("asgId"));
  expect((await workspace(author)).changeSet).toBeFalsy();
}, 90000);

it("refuses the Revert of a rejected Emergency Commit that would bring back an External ASG object onto a Managed ASG", async () => {
  const owner = randomUUID();
  const author = await session(owner);
  const other = await session(randomUUID());
  const { moved } = await legacyPairMoved(author, other);
  const {
    rows: [source],
  } = await sql<{
    set_id: string;
    revision: number;
    base_version: number;
  }>`select c.set_id,c.revision,s.base_version from version_commit c join change_set s on s.id=c.set_id where c.number=${moved}`.execute(
    db,
  );
  if (!source) throw new Error("Missing Commit");
  const sets = async () =>
    (
      await sql`select id from change_set where history_action='revert'`.execute(
        db,
      )
    ).rows;
  const refused = await db
    .transaction()
    .execute((trx) =>
      prepareEmergencyRevert(trx, tenantId, source, owner, moved, () => {}, []),
    );
  expect(refused).toEqual({ status: 422, body: pairRefusal("asgId") });
  expect(await sets()).toEqual([]);
}, 90000);

it("sends an automatic Adopt that a Version with an External ASG object and a Managed ASG on its ASG overtook to Approval", async () => {
  const author = await session(randomUUID());
  const other = await session(randomUUID());
  await allowCommit(author);
  await allowCommit(other);
  await pairSetup();
  // The adoption starts before the External ASG object is published.
  expect((await adoptLegacyHosts(other)).statusCode).toBe(200);
  const external = { ...legacyExternal, adoptMemberChanges: true };
  expect((await putObject(author, external)).statusCode).toBe(200);
  const access = await edit(author, "ext", "External access", "create", {
    source: ["legacy-ext"],
    destination: [zone.id],
    action: "allow",
  });
  expect((await post(app, author, access)).statusCode).toBe(201);
  // app-2 joins legacy in Azure: the Version holds no pair yet.
  await saveNetworkRead(
    db,
    envId,
    1,
    pairNetwork([
      legacyMember("app-1", "10.1.1.10"),
      legacyMember("app-2", "10.1.1.11"),
    ]),
  );
  const [adopt] = await openAdopts();
  if (!adopt) throw new Error("Missing External ASG Adopt");
  expect(adopt.adopt.automatic).toBe(true);
  // A replica from before the check publishes the adoption.
  await sql`delete from rebase_conflict`.execute(db);
  const hosts = await edit(other, "legacy", "Legacy access", "create", {
    source: ["legacy-hosts"],
    destination: [zone.id],
    action: "allow",
  });
  expect((await post(app, other, hosts)).statusCode).toBe(201);
  await setLevel(author, "approver");
  await waitForSubmission(adopt.id);
  await publishApprovedExpiries(db, options, options.commitPrecheck);
  expect(await commitsOf(adopt.id)).toEqual([]);
  expect(await latestNsgs()).not.toContain("10.1.1.11");
}, 90000);

/** The operator switch for private endpoint switches and dual-stack members,
 * set after the last previous replica has drained. */
const enableReferenceAdopt = () =>
  sql`update instance_commit_policy set pe_dualstack_adopt_enabled=true`.execute(
    db,
  );
const nodesSubnet = zone.vnetId + "/subnets/nodes";
const storageEndpoint = provider + "/privateendpoints/storage";
/** Puts a private endpoint into the Zone's subnet. */
function addEndpoint(network: NetworkObservation) {
  const subnet = network.subnets.find((s) => s.id === zone.subnetId);
  if (!subnet) throw new Error("Missing Zone subnet");
  subnet.privateEndpointIps = ["10.0.0.50"];
  network.networkInterfaces.push({
    ...nic("storage-pe", zone.subnetId, "10.0.0.50"),
    privateEndpointId: storageEndpoint,
  });
  network.privateEndpoints.push({
    id: storageEndpoint,
    subnetId: zone.subnetId,
    networkInterfaceIds: [nicId("storage-pe")],
  });
  network.privateEndpointSubnetIds.push(zone.subnetId);
  return network;
}
/** The External ASG's members sit in the Zone's VNet, so the Zone's NSG
 * references the ASG while the Zone holds no private endpoint. */
function referencedNetwork(
  members: Record<string, string[]>,
  subnetId = nodesSubnet,
) {
  const network = observed();
  network.subnets.push({
    region: "eastus",
    privateEndpointNetworkPolicies: "Enabled",
    privateEndpointIps: [],
    reasons: [],
    id: nodesSubnet,
    vnetId: zone.vnetId,
    name: "nodes",
    prefixes: ["10.0.5.0/24"],
    nsgId: null,
  });
  for (const [name, addresses] of Object.entries(members))
    network.networkInterfaces.push({
      ...nic(name, subnetId, ""),
      ipConfigurations: addresses.map((address) => ({ subnetId, address })),
    });
  network.externalAsgs = [
    {
      id: aks,
      ipv6OnlyMemberIds: [],
      members: Object.entries(members).map(([name, addresses]) => ({
        id: nicId(name),
        addresses: addresses.map((address) => ({ subnetId, address })),
      })),
    },
  ];
  return network;
}
async function publishReferenced(
  admin: Cookies,
  network: NetworkObservation,
  rule: Partial<Record<"source" | "destination" | "action", unknown>>,
  objects: Record<string, unknown>[] = [],
) {
  await saveNetworkRead(db, envId, 1, network);
  await writerEvidence();
  // A Version records the observed subnets, so the Zone can reference ASGs.
  const recorded = await edit(admin, "unrelated", "Unrelated", "create", {
    enabled: false,
  });
  expect((await post(app, admin, recorded)).statusCode).toBe(201);
  for (const object of [
    { id: "aks", name: "AKS nodes", kind: "externalAsg", asgId: aks },
    ...objects,
  ]) {
    const created = await putObject(admin, object);
    expect(created.statusCode, created.body).toBe(200);
  }
  const draft = await edit(admin, "nodes", "Nodes access", "create", rule);
  const committed = await post(app, admin, draft);
  expect(committed.statusCode, committed.body).toBe(201);
}
async function preparedReason(setId: string) {
  return (
    await sql<{
      reason: string;
    }>`select reason from audit_entry where "setId"=${setId} and action='prepareInventoryAdopt'`.execute(
      db,
    )
  ).rows.map((r) => r.reason);
}
async function expectWaiting(setId: string) {
  await waitForSubmission(setId);
  await publishApprovedExpiries(db, options, options.commitPrecheck);
  expect(await commitsOf(setId)).toEqual([]);
}

it.each([true, false])(
  "adopts the switch to member IPs when the Zone gets its first private endpoint, once the operator enables it (%s)",
  async (enabled) => {
    const admin = await session(randomUUID());
    await allowCommit(admin);
    if (enabled) await enableReferenceAdopt();
    const before = { "node-1": ["10.0.5.10"] };
    await publishReferenced(admin, referencedNetwork(before), {
      source: ["aks"],
      destination: [zone.id],
      action: "allow",
    });
    expect(await latestNsgs()).toContain(aks.toLowerCase());
    expect(await latestNsgs()).not.toContain("10.0.5.10");
    await setLevel(admin, "four-eyes");
    await saveNetworkRead(db, envId, 1, addEndpoint(referencedNetwork(before)));
    const [adopt, ...rest] = await openAdopts();
    if (!adopt) throw new Error("Missing private endpoint Adopt");
    expect(rest).toEqual([]);
    expect(adopt.adopt).toMatchObject({
      facts: [{ kind: "subnet", id: zone.subnetId.toLowerCase() }],
    });
    expect(adopt.adopt.automatic).toBe(enabled ? true : undefined);
    if (!enabled) {
      expect(adopt.adopt.closesOnly).toBeUndefined();
      await expectWaiting(adopt.id);
      return;
    }
    expect(await preparedReason(adopt.id)).toEqual([
      "Observed inventory changes proposed for automatic adoption",
    ]);
    await runToolCommits(adopt.id);
    expect(
      (
        await sql`select from change_set_approval where set_id=${adopt.id}`.execute(
          db,
        )
      ).rows,
    ).toHaveLength(0);
    const nsgs = await latestNsgs();
    expect(nsgs).toContain("10.0.5.10");
    expect(nsgs).not.toContain(aks.toLowerCase());
    expect(await openAdopts()).toEqual([]);
    // The last private endpoint leaves: the reference comes back on its own.
    await saveNetworkRead(db, envId, 1, referencedNetwork(before));
    const [back] = await openAdopts();
    if (!back) throw new Error("Missing private endpoint Adopt");
    expect(back.adopt.automatic).toBe(true);
    await runToolCommits(back.id);
    expect(await latestNsgs()).toContain(aks.toLowerCase());
    expect(await latestNsgs()).not.toContain("10.0.5.10");
  },
  90000,
);

it("keeps the switch for Approval while the ASG reference stands for a member the Version does not record", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  await enableReferenceAdopt();
  await publishReferenced(
    admin,
    referencedNetwork({ "node-1": ["10.0.5.10"] }),
    { source: ["aks"], destination: [zone.id], action: "deny" },
  );
  await setLevel(admin, "four-eyes");
  // node-2 joined in Azure. The reference denies it until the switch, the
  // member IPs would not, so the switch must not go ahead on its own.
  await saveNetworkRead(
    db,
    envId,
    1,
    addEndpoint(
      referencedNetwork({ "node-1": ["10.0.5.10"], "node-2": ["10.0.5.11"] }),
    ),
  );
  const [adopt, ...rest] = await openAdopts();
  if (!adopt) throw new Error("Missing private endpoint Adopt");
  expect(rest).toEqual([]);
  expect(adopt.adopt.automatic).toBeUndefined();
  expect(adopt.adopt.closesOnly).toBeUndefined();
  expect(
    (adopt.adopt.facts as { kind: string }[]).map((f) => f.kind).sort(),
  ).toEqual(["externalAsg", "subnet"]);
  await expectWaiting(adopt.id);
}, 60000);

it.each([
  ["adopts", true, false],
  ["waits for the operator switch with", false, false],
  ["keeps for Approval on a Zone with a private endpoint", true, true],
] as const)(
  "%s the IPv6 addresses of a new dual-stack External ASG member whose IPv4 address the reference lets in",
  async (_, enabled, endpoint) => {
    const admin = await session(randomUUID());
    await allowCommit(admin);
    if (enabled) await enableReferenceAdopt();
    const node1 = { "node-1": ["10.0.0.10", "fd00::10"] };
    const network = (members: Record<string, string[]>) => {
      const result = referencedNetwork(members, zone.subnetId);
      return endpoint ? addEndpoint(result) : result;
    };
    await publishReferenced(
      admin,
      network(node1),
      {
        source: ["aks"],
        destination: ["outside-v4", "outside-v6"],
        action: "allow",
      },
      [
        {
          id: "outside-v4",
          name: "Outside",
          kind: "cidr",
          prefix: "192.0.2.0/24",
        },
        {
          id: "outside-v6",
          name: "Outside v6",
          kind: "cidr",
          prefix: "2001:db8::/32",
        },
      ],
    );
    expect(await latestNsgs()).toContain("fd00::10");
    expect(await latestNsgs()).toContain(
      endpoint ? "10.0.0.10" : aks.toLowerCase(),
    );
    await setLevel(admin, "four-eyes");
    await saveNetworkRead(
      db,
      envId,
      1,
      network({ ...node1, "node-2": ["10.0.0.11", "fd00::11"] }),
    );
    const [adopt, ...rest] = await openAdopts();
    if (!adopt) throw new Error("Missing External ASG Adopt");
    expect(rest).toEqual([]);
    expect(adopt.adopt).toMatchObject({
      facts: [{ kind: "externalAsg", id: aks.toLowerCase() }],
    });
    if (!enabled || endpoint) {
      expect(adopt.adopt.automatic).toBeUndefined();
      await expectWaiting(adopt.id);
      expect(await latestNsgs()).not.toContain("fd00::11");
      return;
    }
    expect(adopt.adopt.automatic).toBe(true);
    expect(await preparedReason(adopt.id)).toEqual([
      "Observed ASG member changes proposed for automatic adoption",
    ]);
    await runToolCommits(adopt.id);
    const nsgs = await latestNsgs();
    expect(nsgs).toContain("fd00::11");
    expect(nsgs).not.toContain("10.0.0.11");
  },
  60000,
);

it("deploys the switch from the ASG reference to member IPs as one NSG write, without ASG or network interface writes", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  await enableReferenceAdopt();
  const members = { "node-1": ["10.0.5.10"] };
  await publishReferenced(admin, referencedNetwork(members), {
    source: ["aks"],
    destination: [zone.id],
    action: "allow",
  });
  const fake = deploymentFixture(zone.subnetId);
  fake.control.visible = true;
  fake.control.synchronous = true;
  const deployed = await db
    .selectFrom("deployed_state")
    .select("value")
    .where("resource_id", "=", zone.managedNsgId)
    .executeTakeFirstOrThrow();
  if (!("managedNsgId" in deployed.value))
    throw new Error("Missing deployed NSG");
  const previous = {
    kind: "nsg" as const,
    rules: armSecurityRules(deployed.value),
    tags: { "nsgfw-zone": zone.id },
    location: "eastus",
    flushConnection: false,
  };
  await db
    .updateTable("deployed_state")
    .set({ arm_state: JSON.stringify(previous) })
    .where("resource_id", "=", zone.managedNsgId)
    .execute();
  fake.resources.set(zone.subnetId, {
    id: zone.subnetId,
    etag: '"subnet"',
    properties: {
      addressPrefix: zone.prefixes[0],
      networkSecurityGroup: { id: zone.managedNsgId },
      provisioningState: "Succeeded",
    },
  });
  fake.resources.set(zone.managedNsgId, {
    id: zone.managedNsgId,
    etag: '"baseline"',
    location: "eastus",
    tags: previous.tags,
    properties: {
      securityRules: previous.rules,
      provisioningState: "Succeeded",
      flushConnection: false,
    },
  });
  const budget = sharedReadBudget(db);
  const jobs = armDeploymentJobs(
    db,
    tenantId,
    azureEnvironmentAccess(
      tenantId,
      azureRead(fakeCredential, budget, driftFixture(zone.subnetId).transport),
    ),
    deploymentArm(fakeCredential, budget, fake.transport),
    options.commitPrecheck,
  );
  const deployLatest = () =>
    expect
      .poll(
        async () => {
          await jobs.deploy(tenantId, envId);
          return (
            await sql<{
              status: string;
              error: string | null;
            }>`select d.status,d.error from arm_deployment d where d.environment_id=${envId}
              and d.version=(select max(number) from version_commit)`.execute(
              db,
            )
          ).rows[0];
        },
        { timeout: 45000, interval: 100 },
      )
      .toEqual({ status: "deployed", error: null });
  const rules = () =>
    JSON.stringify(
      fake.resources.get(zone.managedNsgId)?.properties.securityRules,
    );
  await deployLatest();
  expect(fake.writes).toEqual([zone.managedNsgId]);
  expect(rules()).toContain(aks);
  expect(rules()).not.toContain("10.0.5.10");

  await saveNetworkRead(db, envId, 1, addEndpoint(referencedNetwork(members)));
  const [adopt] = await openAdopts();
  if (!adopt) throw new Error("Missing private endpoint Adopt");
  expect(adopt.adopt.automatic).toBe(true);
  await runToolCommits(adopt.id);
  await deployLatest();
  expect(fake.writes).toEqual([zone.managedNsgId, zone.managedNsgId]);
  expect(rules()).toContain("10.0.5.10");
  expect(rules()).not.toContain(aks);
}, 90000);

it("keeps a switch for Approval when the last private endpoint leaves and the ASG reference stands for a member the Version does not record", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  await enableReferenceAdopt();
  const before = { "node-1": ["10.0.5.10"] };
  await publishReferenced(admin, addEndpoint(referencedNetwork(before)), {
    source: ["aks"],
    destination: [zone.id],
    action: "allow",
  });
  expect(await latestNsgs()).toContain("10.0.5.10");
  await setLevel(admin, "four-eyes");
  // node-2 joined in Azure. The member IPs keep it out, the reference that
  // comes back with the switch would let it in.
  await saveNetworkRead(
    db,
    envId,
    1,
    referencedNetwork({ ...before, "node-2": ["10.0.5.11"] }),
  );
  const [adopt, ...rest] = await openAdopts();
  if (!adopt) throw new Error("Missing private endpoint Adopt");
  expect(rest).toEqual([]);
  expect(adopt.adopt.automatic).toBeUndefined();
  expect(
    (adopt.adopt.facts as { kind: string }[]).map((f) => f.kind).sort(),
  ).toEqual(["externalAsg", "subnet"]);
  await expectWaiting(adopt.id);
  expect(await latestNsgs()).not.toContain(aks.toLowerCase());
}, 60000);

/** A Managed ASG whose members sit in the Zone's VNet, so the Zone's NSG
 * references it while the Zone holds no private endpoint. */
async function publishWeb(admin: Cookies, network: NetworkObservation) {
  await saveNetworkRead(db, envId, 1, network);
  await writerEvidence();
  const recorded = await edit(admin, "unrelated", "Unrelated", "create", {
    enabled: false,
  });
  expect((await post(app, admin, recorded)).statusCode).toBe(201);
  const catalog = (
    await app.inject({ url: "/api/objects/workloads", cookies: admin })
  ).json<{ workload: Workload }[]>();
  const found = catalog.find((c) => c.workload.name === "node-1");
  if (!found) throw new Error("Missing workload node-1");
  const created = await putObject(admin, {
    id: "web",
    name: "Web",
    kind: "managedAsg",
    workloads: [found.workload.id],
  });
  expect(created.statusCode, created.body).toBe(200);
  const draft = await edit(admin, "web", "Web access", "create", {
    source: ["web"],
    destination: [zone.id],
    action: "allow",
  });
  const committed = await post(app, admin, draft);
  expect(committed.statusCode, committed.body).toBe(201);
  const {
    rows: [web],
  } = await sql<{
    id: string | null;
  }>`select lower(managed_asg#>>'{workloads,0,managedAsgId}') id from rule_base_value
    where kind='managedAddress' and id='web' and end_version is null`.execute(
    db,
  );
  if (!web?.id) throw new Error("Missing Managed ASG");
  return web.id;
}
/** Open Drift the Drift poll keeps for the Managed ASG, or for a network
 * interface whose Azure membership names it. */
async function managedAsgDrift(
  kind: "join" | "ipv6" | "privateEndpoint" | "asg",
  managed: string,
) {
  const member = (name: string, ip: string) => ({
    nicId: nicId(name).toLowerCase(),
    environmentId: envId,
    vnetId: zone.vnetId.toLowerCase(),
    ips: [ip],
    asgs: [],
    region: "eastus",
    ...(kind === "privateEndpoint" && { privateEndpoint: true }),
  });
  const nicDrift = (name: string, ip: string, field: string, held: string[]) =>
    [
      nicId(name),
      { kind: "nic", asgs: held, managed: [managed] },
      [{ field: field + managed, deployed: "false", azure: "true" }],
      member(name, ip),
    ] as const;
  const [resource, baseline, differences, facts] =
    kind === "asg"
      ? ([
          managed,
          { kind: "asg", tags: { "nsgfw-managed-by": "x" }, location: null },
          [
            {
              field: "tags/nsgfw-managed-by",
              deployed: JSON.stringify("x"),
              azure: "null",
            },
          ],
          null,
        ] as const)
      : kind === "ipv6"
        ? nicDrift("node-1", "10.0.5.10", "ipv6ApplicationSecurityGroups/", [
            managed,
          ])
        : nicDrift(
            kind === "join" ? "rogue" : "storage-pe",
            kind === "join" ? "10.0.5.20" : "10.0.5.30",
            "applicationSecurityGroups/",
            [],
          );
  await sql`insert into resource_drift(environment_id,kind,resource_id,baseline,differences,detected_at,checked_at,source,member)
    values(${envId},${kind === "asg" ? "asg" : "nic"},${resource.toLowerCase()},${JSON.stringify(baseline)}::jsonb,
      ${JSON.stringify(differences)}::jsonb,clock_timestamp(),clock_timestamp(),'poll',${JSON.stringify(facts)}::jsonb)`.execute(
    db,
  );
}

it.each([
  ["a network interface joined it in Azure", "join"],
  ["an IPv6 IP configuration holds it", "ipv6"],
  ["a private endpoint joined it", "privateEndpoint"],
  ["the Managed ASG itself drifted", "asg"],
  ["nothing drifted", undefined],
] as const)(
  "keeps the switch back to a Managed ASG reference for Approval while the Managed ASG has open Drift (%s)",
  async (_, drift) => {
    const admin = await session(randomUUID());
    await allowCommit(admin);
    await enableReferenceAdopt();
    const members = { "node-1": ["10.0.5.10"] };
    const managed = await publishWeb(
      admin,
      addEndpoint(referencedNetwork(members)),
    );
    expect(await latestNsgs()).toContain("10.0.5.10");
    expect(await latestNsgs()).not.toContain(managed);
    await setLevel(admin, "four-eyes");
    if (drift) await managedAsgDrift(drift, managed);
    // The last private endpoint leaves: the NSG would trade the member IPs
    // for a reference that Azure may match with more network interfaces.
    await saveNetworkRead(db, envId, 1, referencedNetwork(members));
    const [adopt, ...rest] = await openAdopts();
    if (!adopt) throw new Error("Missing private endpoint Adopt");
    expect(rest).toEqual([]);
    expect(adopt.adopt).toMatchObject({
      facts: [{ kind: "subnet", id: zone.subnetId.toLowerCase() }],
    });
    if (drift) {
      expect(adopt.adopt.automatic).toBeUndefined();
      await expectWaiting(adopt.id);
      expect(await latestNsgs()).not.toContain(managed);
      return;
    }
    expect(adopt.adopt.automatic).toBe(true);
    await runToolCommits(adopt.id);
    expect(await latestNsgs()).toContain(managed);
  },
  90000,
);

it("reads Managed ASG Drift again when the tool commits a private endpoint switch", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  await enableReferenceAdopt();
  const members = { "node-1": ["10.0.5.10"] };
  const managed = await publishWeb(
    admin,
    addEndpoint(referencedNetwork(members)),
  );
  await setLevel(admin, "four-eyes");
  await saveNetworkRead(db, envId, 1, referencedNetwork(members));
  const [adopt] = await openAdopts();
  if (!adopt) throw new Error("Missing private endpoint Adopt");
  expect(adopt.adopt.automatic).toBe(true);
  // Drift is no part of the inventory poll that proposed the switch.
  await managedAsgDrift("join", managed);
  await expectWaiting(adopt.id);
  expect(await latestNsgs()).not.toContain(managed);
}, 60000);

it("leaves a prepared private endpoint switch for Approval once the operator turns the switch off", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  await enableReferenceAdopt();
  const before = { "node-1": ["10.0.5.10"] };
  await publishReferenced(admin, referencedNetwork(before), {
    source: ["aks"],
    destination: [zone.id],
    action: "allow",
  });
  await setLevel(admin, "four-eyes");
  await saveNetworkRead(db, envId, 1, addEndpoint(referencedNetwork(before)));
  const [adopt] = await openAdopts();
  if (!adopt) throw new Error("Missing private endpoint Adopt");
  expect(adopt.adopt.automatic).toBe(true);
  await sql`update instance_commit_policy set pe_dualstack_adopt_enabled=false`.execute(
    db,
  );
  await expectWaiting(adopt.id);
  expect(await latestNsgs()).not.toContain("10.0.5.10");
}, 60000);

it.each([
  ["a Rule that references an ASG with IPv6 members", "dual", false],
  ["an unrelated Rule", "outside-v4", true],
] as const)(
  "checks a private endpoint switch again on the Version that %s rebased it onto",
  async (_, source, adopted) => {
    const admin = await session(randomUUID());
    await allowCommit(admin);
    await enableReferenceAdopt();
    const dualStack = asgId("dual");
    const dualAddresses = [
      { subnetId: nodesSubnet, address: "10.0.5.40" },
      { subnetId: nodesSubnet, address: "fd00::40" },
    ];
    const network = (endpoint: boolean) => {
      const result = referencedNetwork({ "node-1": ["10.0.5.10"] });
      result.networkInterfaces.push({
        ...nic("dual-1", nodesSubnet, ""),
        ipConfigurations: dualAddresses,
      });
      result.externalAsgs?.push({
        id: dualStack,
        ipv6OnlyMemberIds: [],
        members: [{ id: nicId("dual-1"), addresses: dualAddresses }],
      });
      return endpoint ? addEndpoint(result) : result;
    };
    await publishReferenced(
      admin,
      network(false),
      { source: ["aks"], destination: [zone.id], action: "allow" },
      [
        {
          id: "dual",
          name: "Dual stack",
          kind: "externalAsg",
          asgId: dualStack,
        },
        {
          id: "outside-v4",
          name: "Outside",
          kind: "cidr",
          prefix: "192.0.2.0/24",
        },
      ],
    );
    await saveNetworkRead(db, envId, 1, network(true));
    const [adopt] = await openAdopts();
    if (!adopt) throw new Error("Missing private endpoint Adopt");
    expect(adopt.adopt.automatic).toBe(true);
    // A Rule lands before the tool commits. One that references an ASG with
    // IPv6 members makes the switched NSG trade that reference as well.
    const draft = await edit(admin, "landed", "Landed access", "create", {
      source: [source],
      destination: [zone.id],
      action: "allow",
    });
    const committed = await post(app, admin, draft);
    expect(committed.statusCode, committed.body).toBe(201);
    await setLevel(admin, "four-eyes");
    if (adopted) {
      await runToolCommits(adopt.id);
      expect(await latestNsgs()).toContain("10.0.5.10");
      return;
    }
    expect(await latestNsgs()).toContain(dualStack.toLowerCase());
    await expectWaiting(adopt.id);
    expect(await latestNsgs()).not.toContain("10.0.5.10");
  },
  90000,
);

it("proposes the other changes of an External ASG for Approval once the automatic Adopt of its dual-stack member has stalled", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  await enableReferenceAdopt();
  const before = {
    "node-0": ["10.0.0.9", "fd00::9"],
    "node-1": ["10.0.0.10", "fd00::10"],
  };
  const network = (members: Record<string, string[]>) =>
    referencedNetwork(members, zone.subnetId);
  await publishReferenced(
    admin,
    network(before),
    {
      source: ["aks"],
      destination: ["outside-v4", "outside-v6"],
      action: "allow",
    },
    [
      {
        id: "outside-v4",
        name: "Outside",
        kind: "cidr",
        prefix: "192.0.2.0/24",
      },
      {
        id: "outside-v6",
        name: "Outside v6",
        kind: "cidr",
        prefix: "2001:db8::/32",
      },
    ],
  );
  expect(await latestNsgs()).toContain("fd00::9");
  await setLevel(admin, "four-eyes");
  // node-2 joins with IPv6 while node-0 leaves, whose IPv6 address the NSG
  // carries through the IP fallback.
  const after = network({
    "node-1": before["node-1"],
    "node-2": ["10.0.0.11", "fd00::11"],
  });
  await saveNetworkRead(db, envId, 1, after);
  const [automatic, ...rest] = await openAdopts();
  if (!automatic) throw new Error("Missing dual-stack Adopt");
  expect(rest).toEqual([]);
  expect(automatic.adopt.automatic).toBe(true);
  expect(JSON.stringify(automatic.adopt.facts)).toContain(
    nicId("node-0").toLowerCase(),
  );
  await sql`update change_set_submission set submitted_at=clock_timestamp()-interval '61 minutes'
    where set_id=${automatic.id}`.execute(db);
  await saveNetworkRead(db, envId, 1, after);
  const adopts = await openAdopts();
  expect(adopts.map((a) => a.id)).toContain(automatic.id);
  const waiting = adopts.find((a) => a.id !== automatic.id);
  if (!waiting) throw new Error("Missing Adopt for the leave of node-0");
  expect(waiting.adopt.automatic).toBeUndefined();
  const facts = JSON.stringify(waiting.adopt.facts);
  expect(facts).toContain(aks.toLowerCase());
  expect(facts).toContain(nicId("node-2").toLowerCase());
  expect(facts).not.toContain(nicId("node-0").toLowerCase());
}, 90000);

/** The Environment moves to a bootstrapped Terraform root. */
const terraformMode = () =>
  db
    .updateTable("environment")
    .set({
      deployment_mode: "Terraform",
      terraform_bootstrapped: true,
      terraform_bootstrap_state: JSON.stringify({
        completed: [subscriptionId],
      }),
      terraform_settings: JSON.stringify({
        owner: "test",
        name: "terraform",
        baseBranch: "main",
        pathPattern: ".",
        autoMerge: false,
        contractVersion: 1,
        applyTimeoutMinutes: 120,
      }),
    })
    .where("id", "=", envId)
    .execute();

it("refuses adopting an ASG in place in a Terraform Environment and blocks a Preview that still carries one", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  await enableAutoAdopt();
  const network = observed();
  const member = (name: string, address: string) => ({
    id: nicId(name),
    addresses: [{ subnetId: appSubnet, address }],
  });
  network.externalAsgs = [
    {
      id: asgId("legacy"),
      ipv6OnlyMemberIds: [],
      members: [member("app-1", "10.1.1.10")],
    },
    {
      id: asgId("spare"),
      ipv6OnlyMemberIds: [],
      members: [member("app-2", "10.1.1.11")],
    },
  ];
  await saveNetworkRead(db, envId, 1, network);
  await writerEvidence();
  const adopt = (id: string, name: string) =>
    putObject(admin, {
      id,
      name,
      kind: "managedAsg",
      workloads: [],
      adoptAsgId: asgId(name),
    });
  // Drafted while the Environment still deployed through ARM.
  const adopted = await adopt("legacy-hosts", "legacy");
  expect(adopted.statusCode, adopted.body).toBe(200);
  await edit(admin, "legacy", "Legacy access", "create", {
    source: ["legacy-hosts"],
    destination: [zone.id],
    action: "allow",
  });
  await terraformMode();
  // The pipeline would create the ASG that already exists.
  const refused = await adopt("spare-hosts", "spare");
  expect(refused.statusCode).toBe(422);
  expect(refused.json()).toEqual({
    errors: [{ code: "asgAdoptTerraform", params: { path: ["adoptAsgId"] } }],
  });
  // The next revision of the draft gets a Preview that names the adoption.
  const probe = await putObject(admin, {
    id: "probe",
    name: "Probe",
    kind: "ip",
    address: "10.9.9.9",
  });
  expect(probe.statusCode, probe.body).toBe(200);
  await expect
    .poll(
      async () =>
        (
          await app.inject({
            url: "/api/change-sets/current/preview",
            cookies: admin,
          })
        ).json<{ summary: { reason?: string } | null }>().summary?.reason,
      { timeout: 10000 },
    )
    .toBe("asgAdoptTerraform");
}, 60000);

it("lets a Draft drop an ASG adopted in place before its Environment moved to Terraform, and deploys without writing that ASG", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  await enableAutoAdopt();
  const legacy = asgId("legacy");
  const network = observed();
  network.externalAsgs = [
    {
      id: legacy,
      ipv6OnlyMemberIds: [],
      members: [
        {
          id: nicId("app-1"),
          addresses: [{ subnetId: appSubnet, address: "10.1.1.10" }],
        },
      ],
    },
  ];
  await saveNetworkRead(db, envId, 1, network);
  await writerEvidence();
  const adopted = await putObject(admin, {
    id: "legacy-hosts",
    name: "Legacy",
    kind: "managedAsg",
    workloads: [],
    adoptAsgId: legacy,
  });
  expect(adopted.statusCode, adopted.body).toBe(200);
  const draft = await edit(admin, "legacy", "Legacy access", "create", {
    source: ["legacy-hosts"],
    destination: [zone.id],
    action: "allow",
  });
  expect((await post(app, admin, draft)).statusCode).toBe(201);
  await terraformMode();
  // Azure holds the Deployed NSG and subnet, and the ASG untagged with its
  // member.
  const azure = new Map<
    string,
    {
      id: string;
      location?: string;
      tags?: Record<string, unknown>;
      properties: Record<string, unknown>;
    }
  >();
  for (const row of await db
    .selectFrom("deployed_state")
    .selectAll()
    .where("environment_id", "=", envId)
    .execute()) {
    const { value } = row;
    azure.set(
      row.resource_id.toLowerCase(),
      "managedNsgId" in value
        ? {
            id: row.resource_id,
            location: "eastus",
            tags: {},
            properties: {
              securityRules: armSecurityRules(value),
              flushConnection: false,
              provisioningState: "Succeeded",
            },
          }
        : {
            id: row.resource_id,
            properties: {
              networkSecurityGroup: value.nsgId && { id: value.nsgId },
              provisioningState: "Succeeded",
            },
          },
    );
  }
  azure.set(legacy.toLowerCase(), {
    id: legacy,
    location: "eastus",
    tags: {},
    properties: { provisioningState: "Succeeded" },
  });
  const member = [
    {
      name: "primary",
      properties: {
        privateIPAddress: "10.1.1.10",
        privateIPAddressVersion: "IPv4",
        subnet: { id: appSubnet },
        applicationSecurityGroups: [{ id: legacy }],
      },
    },
  ];
  azure.set(nicId("app-1").toLowerCase(), {
    id: nicId("app-1"),
    properties: { provisioningState: "Succeeded", ipConfigurations: member },
  });
  const { git, pulls, revisions } = terraformGitFixture();
  const terraform = terraformGithubJobs(db, tenantId, git, {
    get: (id) => Promise.resolve(azure.get(id.toLowerCase()) ?? null),
  });
  const deployment = async () => {
    await terraform.deploy(tenantId, envId);
    return (
      await sql<{
        version: number;
        status: string;
        error: string | null;
      }>`select version,status,error from arm_deployment where environment_id=${envId}
        order by version desc limit 1`.execute(db)
    ).rows[0];
  };
  // Only an ARM Deployment records the adopted ASG as Deployed, so the
  // pipeline would create the ASG that exists.
  await expect
    .poll(deployment, { timeout: 20000, interval: 100 })
    .toMatchObject({ status: "failed", error: "Drift: " + legacy });
  expect(pulls.size).toBe(0);
  // A Draft drops the Rule and the object, and closes some traffic, so the
  // Deployment pre-checks the root.
  const dropped = await app.inject({
    method: "POST",
    url: "/api/rules/actions",
    cookies: admin,
    headers: { origin },
    payload: {
      token: (await workspace(admin)).token,
      verb: "delete",
      ids: ["legacy"],
    },
  });
  expect(dropped.statusCode, dropped.body).toBe(200);
  const removed = await app.inject({
    method: "DELETE",
    url: "/api/objects/addresses/legacy-hosts",
    cookies: admin,
    headers: { origin },
    payload: { token: (await workspace(admin)).token },
  });
  expect(removed.statusCode, removed.body).toBe(200);
  const closing = await edit(admin, "closing", "Closing", "create");
  expect((await post(app, admin, closing)).statusCode).toBe(201);
  await expect
    .poll(
      async () => {
        await terraform.deploy(tenantId, envId);
        return pulls.size;
      },
      { timeout: 20000, interval: 100 },
    )
    .toBe(1);
  const bytes = revisions.get("merge-1")?.get("nsgfw.contract.json");
  const pull = pulls.get(1);
  if (!bytes || !pull) throw new Error("Missing Terraform pull request");
  const contract = JSON.parse(bytes) as {
    nsgs: Record<
      string,
      {
        location: string;
        flushConnection: boolean;
        tags: Record<string, string>;
        securityRules: unknown[];
      }
    >;
    asgs: Record<string, unknown>;
    asgMemberships: Record<string, unknown>;
  };
  // The contract holds no Managed ASG, so the pipeline leaves the ASG alone.
  expect(contract.asgs).toEqual({});
  expect(contract.asgMemberships).toEqual({});
  pull.state = "merged";
  revisions.set("main", new Map([["nsgfw.contract.json", bytes]]));
  for (const [id, nsg] of Object.entries(contract.nsgs)) {
    const live = azure.get(id);
    if (!live) throw new Error("Missing NSG " + id);
    live.location = nsg.location;
    live.tags = { ...live.tags, ...nsg.tags };
    live.properties = {
      ...live.properties,
      securityRules: structuredClone(nsg.securityRules),
      flushConnection: nsg.flushConnection,
    };
  }
  await expect
    .poll(deployment, { timeout: 20000, interval: 100 })
    .toMatchObject({ status: "deployed", error: null });
  expect(
    (
      await sql`select kind from arm_resource_write where environment_id=${envId}
        and version=${await latestVersion()} order by position`.execute(db)
    ).rows,
  ).toEqual([{ kind: "updateNsg" }]);
  expect(azure.get(legacy.toLowerCase())?.tags).toEqual({});
  expect(member[0]?.properties.applicationSecurityGroups).toEqual([
    { id: legacy },
  ]);
  expect(await deployedAsgs()).toEqual([]);
}, 90000);
