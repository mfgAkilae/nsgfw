import { driftFixture } from "../../../packages/azure/test/drift-fixture.js";
import { driftJobs } from "../src/drift-worker.js";
import { azureRead, azureEnvironmentAccess, deploymentArm } from "@nsgfw/azure";
import { sharedReadBudget } from "@nsgfw/db";
import { addSecondZone, subscriptionId } from "./publication-fixture.js";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { sql } from "kysely";
import {
  runArmDeployment,
  runDriftCheck,
  submitPreparedExpiries,
  publishApprovedExpiries,
  type DriftReader,
} from "@nsgfw/db";
import type { NetworkObservation } from "@nsgfw/model/inventory";
import {
  app,
  db,
  tenantId,
  envId,
  origin,
  session,
  zone,
  allowCommit,
  post,
  edit,
  options,
  restartServer,
} from "./publication-fixture.js";

vi.mock("@nsgfw/git", () => ({}));

function observed(): NetworkObservation {
  const subnet = {
    id: zone.subnetId,
    vnetId: zone.vnetId,
    name: "edge",
    region: "eastus",
    prefixes: ["10.0.4.0/24"],
    privateEndpointNetworkPolicies: "Enabled" as const,
    privateEndpointIps: [],
    nsgId: zone.managedNsgId,
    reasons: [],
  };
  return {
    vnets: [
      {
        id: zone.vnetId,
        name: "estate",
        region: "eastus",
        addressSpaces: ["10.0.0.0/16"],
        peerings: [],
      },
    ],
    subnets: [
      subnet,
      {
        ...subnet,
        id: subnet.id + "-idle",
        prefixes: ["10.0.7.0/24"],
        nsgId: null,
      },
    ],
    networkInterfaces: [],
    privateEndpoints: [],
    privateEndpointSubnetIds: [],
  };
}
function changePrefix(network: NetworkObservation, prefix: string) {
  const subnet = network.subnets.find((s) => s.id === zone.subnetId);
  if (!subnet) throw new Error("Missing fixture subnet");
  subnet.prefixes = [prefix];
}
async function poll(network: NetworkObservation) {
  await sql`update drift_check set polled_through=null,reconciled_through=null`.execute(
    db,
  );
  const reader: DriftReader = {
    authorize: async () => {},
    authorizeMembership: async () => {},
    inventory: () => Promise.resolve(network),
    changes: () => Promise.resolve(new Set()),
    observe: () => Promise.resolve([]),
    securityLayers: () =>
      Promise.resolve({
        avnm: new Map(),
        nic: new Map(),
        applicability: new Map(),
      }),
  };
  await runDriftCheck(db, tenantId, envId, reader);
}
const proposals = () =>
  sql<{
    id: string;
    revision: number;
  }>`select id,revision from change_set s where inventory_adopt is not null and not discarded and not exists(select from version_commit where set_id=s.id)`.execute(
    db,
  );
it("keeps an impactful inventory delta in Review across restarts and commits independent neutral facts", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  const network = observed();
  await poll(network);
  const first = (await proposals()).rows;
  expect(first).toHaveLength(1);
  await restartServer("app", {});
  await poll(network);
  expect((await proposals()).rows).toEqual(first);
  const ordinary = await edit(
    admin,
    "neutral",
    "Independent change",
    "create",
    { enabled: false },
  );
  expect((await post(app, admin, ordinary)).statusCode).toBe(201);
  const pinned = (
    await db
      .selectFrom("version_translation")
      .selectAll()
      .where("version", "=", 1)
      .executeTakeFirstOrThrow()
  ).inventory;
  expect(pinned.subnets?.find((s) => s.id === zone.subnetId)?.prefixes).toEqual(
    zone.prefixes,
  );
  expect(pinned.subnets?.find((s) => s.id.endsWith("-idle"))?.prefixes).toEqual(
    ["10.0.7.0/24"],
  );
  const [set] = (await proposals()).rows;
  if (!set) throw Error("Missing Adopt");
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
          await app.inject({ url: "/api/change-sets/reviews", cookies: admin })
        )
          .json<{ id: string; canClaim: boolean }[]>()
          .some((r) => r.id === set.id && r.canClaim);
      },
      { timeout: 10000 },
    )
    .toBe(true);
  await publishApprovedExpiries(db, options, options.commitPrecheck);
  expect((await proposals()).rows).toHaveLength(1);
  const limited = randomUUID();
  await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by) values(${tenantId},'instance','user',${limited},'viewer','fixture')`.execute(
    db,
  );
  const claim = (cookies: typeof admin) =>
    app.inject({
      url: "/api/instance/inventory-adopt/" + set.id + "/claim",
      method: "POST",
      headers: { origin },
      cookies,
    });
  expect((await claim(await session(limited, false))).statusCode).toBe(403);
  expect((await claim(admin)).statusCode).toBe(200);
  const detail = await app.inject({
    url: "/api/change-sets/" + set.id + "/previews/" + String(set.revision),
    cookies: admin,
  });
  expect(
    detail.json<{ openAdoptZones: { id: string; name: string }[] }>()
      .openAdoptZones,
  ).toEqual([{ id: zone.id, name: zone.name }]);
  const current = (
    await app.inject({
      url: "/api/change-sets/current/preview",
      cookies: admin,
    })
  ).json<{ revision: number; token: string }>();
  const committed = await post(app, admin, {
    setId: set.id,
    revision: current.revision,
    token: current.token,
    description: "Adopt Azure inventory",
  });
  expect(committed.statusCode, committed.body).toBe(201);
  await poll(network);
  expect((await proposals()).rows).toEqual([]);
  const after = await db
    .selectFrom("version_translation")
    .select("inventory")
    .where("version", "=", 2)
    .executeTakeFirstOrThrow();
  expect(
    after.inventory.subnets?.find((s) => s.id === zone.subnetId)?.prefixes,
  ).toEqual(["10.0.4.0/24"]);
}, 30000);

it.each(["remove", "forget", "rehome"] as const)(
  "resolves a verified inventory flag through a reviewed %s",
  async (action) => {
    const admin = await session(randomUUID());
    await allowCommit(admin);
    const network = observed();
    let destination: string | undefined;
    if (action === "remove") {
      await poll({ ...network, subnets: [] });
    } else {
      const membership = await db
        .selectFrom("environment_member")
        .selectAll()
        .where("environment_id", "=", envId)
        .executeTakeFirstOrThrow();
      await db
        .deleteFrom("environment_member")
        .where("environment_id", "=", envId)
        .execute();
      if (action === "rehome") {
        destination = randomUUID();
        const old = await db
          .selectFrom("environment")
          .selectAll()
          .where("id", "=", envId)
          .executeTakeFirstOrThrow();
        await db
          .insertInto("environment")
          .values({
            ...old,
            id: destination,
            name: "New Environment",
            scope: JSON.stringify(old.scope),
          })
          .execute();
        await db
          .insertInto("environment_member")
          .values({ ...membership, environment_id: destination })
          .execute();
        const reader: DriftReader = {
          authorize: async () => {},
          authorizeMembership: async () => {},
          inventory: () => Promise.resolve(network),
          changes: () => Promise.resolve(new Set()),
          observe: () => Promise.resolve([]),
          securityLayers: () =>
            Promise.resolve({
              avnm: new Map(),
              nic: new Map(),
              applicability: new Map(),
            }),
        };
        await runDriftCheck(db, tenantId, destination, reader);
      }
    }
    expect((await proposals()).rows).toHaveLength(0);
    const url = "/api/zones/" + zone.id + "/removal";
    const inspect = (await app.inject({ url, cookies: admin })).json<{
      token: string;
      flag: { reason: string; destination?: string };
    }>();
    expect(inspect.flag.reason).toBe(
      action === "remove" ? "subnetDeleted" : "subscriptionLeft",
    );
    const stage = await app.inject({
      url,
      method: "POST",
      cookies: admin,
      headers: { origin },
      payload: {
        token: inspect.token,
        resolution: action,
        removeReferences: true,
      },
    });
    expect(stage.statusCode, stage.body).toBe(204);
    const current = async () =>
      (
        await app.inject({
          url: "/api/change-sets/current/preview",
          cookies: admin,
        })
      ).json<{
        setId: string;
        revision: number;
        token: string;
        summary?: { status: string };
      }>();
    await expect
      .poll(async () => (await current()).summary?.status)
      .toBe("ready");
    const { setId, revision, token } = await current();
    const review = (
      await app.inject({
        url: "/api/change-sets/" + setId + "/previews/" + String(revision),
        cookies: admin,
      })
    ).json<{ artifact: { plan: { writes: { kind: string }[] } } }>();
    expect(review.artifact.plan.writes.map((w) => w.kind)).toEqual(
      action === "remove" ? ["deleteNsg"] : [],
    );
    const result = await post(app, admin, {
      setId,
      revision,
      token,
      description: action + " flagged Zone",
    });
    expect(result.statusCode, result.body).toBe(201);
    const active = await db
      .selectFrom("rule_base_value")
      .select("value")
      .where("kind", "=", "zone")
      .where("end_version", "is", null)
      .execute();
    if (action === "rehome")
      expect(active).toMatchObject([
        { value: { id: zone.id, environmentId: destination } },
      ]);
    else expect(active).toHaveLength(0);
    const checkpoints = await db
      .selectFrom("deployed_state")
      .select(["environment_id", "resource_id"])
      .execute();
    if (action === "forget") expect(checkpoints).toHaveLength(0);
    if (action === "rehome")
      expect(checkpoints.every((c) => c.environment_id === destination)).toBe(
        true,
      );
  },
);

it("prepares one scoped Adopt from fake ARM reads and denies a single-Zone editor after the other Zone changes", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  await addSecondZone("peer", "strict", true);
  const fake = driftFixture(zone.subnetId);
  const credential = {
    getToken: () =>
      Promise.resolve({
        token: "fake",
        expiresOnTimestamp: Date.now() + 60000,
      }),
  };
  const read = azureRead(credential, sharedReadBudget(db), fake.transport);
  const jobs = driftJobs(
    db,
    tenantId,
    azureEnvironmentAccess(tenantId, read),
    read,
    deploymentArm(credential, sharedReadBudget(db), fake.transport),
  );
  fake.inventoryRows.push(
    {
      id: "/subscriptions/" + subscriptionId,
      name: "test",
      type: "microsoft.resources/subscriptions",
    },
    {
      id: zone.vnetId,
      name: "estate",
      location: "eastus",
      type: "microsoft.network/virtualnetworks",
      properties: {
        addressSpace: { addressPrefixes: ["10.0.0.0/16"] },
        virtualNetworkPeerings: [],
        subnets: [zone.subnetId, zone.subnetId + "-b"].map((id, i) => ({
          id,
          name: id.split("/").at(-1),
          properties: {
            addressPrefix: "10.0." + String(i + 4) + ".0/24",
            privateEndpointNetworkPolicies: "Enabled",
          },
        })),
      },
    },
  );
  await jobs.observe(tenantId, envId);
  const [set] = (await proposals()).rows;
  expect(set).toBeDefined();
  if (!set) return;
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
          await app.inject({ url: "/api/change-sets/reviews", cookies: admin })
        )
          .json<{ id: string; canClaim: boolean }[]>()
          .some((r) => r.id === set.id && r.canClaim);
      },
      { timeout: 10000 },
    )
    .toBe(true);
  const limited = randomUUID();
  await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by) values(${tenantId},${"zone:" + zone.id},'user',${limited},'editor','fixture')`.execute(
    db,
  );
  const cookies = await session(limited, false);
  const claim = () =>
    app.inject({
      url: "/api/instance/inventory-adopt/" + set.id + "/claim",
      method: "POST",
      headers: { origin },
      cookies,
    });
  expect((await claim()).statusCode).toBe(404);
  await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by) values(${tenantId},'zone:peer','user',${limited},'editor','fixture')`.execute(
    db,
  );
  expect((await claim()).statusCode).toBe(200);
  const current = (
    await app.inject({ url: "/api/change-sets/current/preview", cookies })
  ).json<{ revision: number; token: string }>();
  await sql`delete from scope_assignment where principal_id=${limited} and scope='zone:peer'`.execute(
    db,
  );
  const result = await post(app, cookies, {
    setId: set.id,
    revision: current.revision,
    token: current.token,
    description: "Adopt after revocation",
  });
  expect(result.statusCode, result.body).toBe(403);
  expect(
    (await db.selectFrom("rule_base_version").select("number").execute()).map(
      (v) => v.number,
    ),
  ).toEqual([0]);
});

it("publishes an approved four-eyes Adopt once and fences a stale claimed proposal", async () => {
  const admin = await session(randomUUID());
  const network = observed();
  await poll(network);
  const [set] = (await proposals()).rows;
  if (!set) throw Error("Missing proposal");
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
          await app.inject({
            url: "/api/change-sets/" + set.id + "/decision",
            method: "POST",
            headers: { origin },
            cookies: admin,
            payload: { decision: "approve", revision: set.revision },
          })
        ).statusCode;
      },
      { timeout: 10000 },
    )
    .toBe(204);
  await publishApprovedExpiries(db, options, options.commitPrecheck);
  await publishApprovedExpiries(db, options, options.commitPrecheck);
  expect(
    (
      await sql<{
        actor_id: string;
      }>`select actor_id from version_commit where set_id=${set.id}`.execute(db)
    ).rows,
  ).toEqual([{ actor_id: "tool:inventory-adopt" }]);
  await allowCommit(admin);
  changePrefix(network, "10.0.9.0/24");
  await poll(network);
  const [next] = (await proposals()).rows;
  if (!next) throw Error("Missing follow-up proposal");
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
          await app.inject({
            url: "/api/instance/inventory-adopt/" + next.id + "/claim",
            method: "POST",
            headers: { origin },
            cookies: admin,
          })
        ).statusCode;
      },
      { timeout: 10000 },
    )
    .toBe(200);
  const current = (
    await app.inject({
      url: "/api/change-sets/current/preview",
      cookies: admin,
    })
  ).json<{ revision: number; token: string }>();
  changePrefix(network, "10.0.11.0/24");
  await poll(network);
  const stale = await post(app, admin, {
    setId: next.id,
    revision: current.revision,
    token: current.token,
    description: "Stale Adopt",
  });
  expect(stale.statusCode, stale.body).toBe(409);
  expect(stale.json()).toMatchObject({ reason: "inventoryChanged" });
});

it("publishes a proven closing Adopt under none after a restart without a claim or approval", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  const ordinary = await edit(
    admin,
    "egress",
    "Allow egress from Edge",
    "create",
    { action: "allow" },
  );
  expect((await post(app, admin, ordinary)).statusCode).toBe(201);
  const network = observed();
  changePrefix(network, "10.0.0.0/25");
  await poll(network);
  const [set] = (await proposals()).rows;
  if (!set) throw Error("Missing closing proposal");
  expect(
    (
      await sql<{
        closing: boolean;
      }>`select inventory_adopt @> '{"closesOnly":true}'::jsonb closing from change_set where id=${set.id}`.execute(
        db,
      )
    ).rows[0]?.closing,
  ).toBe(true);
  await restartServer("app", {});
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
        return (
          await sql<{
            actor: string;
          }>`select actor_id actor from version_commit where set_id=${set.id}`.execute(
            db,
          )
        ).rows;
      },
      { timeout: 10000 },
    )
    .toEqual([{ actor: "tool:inventory-adopt" }]);
  await publishApprovedExpiries(db, options, options.commitPrecheck);
  expect((await proposals()).rows).toEqual([]);
  expect(
    (
      await sql`select from change_set_approval where set_id=${set.id}`.execute(
        db,
      )
    ).rows,
  ).toHaveLength(0);
});

it("keeps the queued NSG write skipped across worker restarts when its Zone subnet disappears", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  const change = await edit(admin, "egress", "Allow egress", "create", {
    action: "allow",
  });
  expect((await post(app, admin, change)).statusCode).toBe(201);
  const network = observed();
  await poll({ ...network, subnets: [] });
  const forbidden = () => {
    throw new Error("Attempted ARM access to held resource");
  };
  const run = () =>
    runArmDeployment(
      db,
      tenantId,
      envId,
      forbidden,
      forbidden,
      (writes) => {
        expect(
          writes.some(
            (w) =>
              w.resourceId.toLowerCase() === zone.managedNsgId.toLowerCase(),
          ),
        ).toBe(false);
        return Promise.resolve(null);
      },
      undefined,
      {},
    );
  await run();
  await restartServer("app", {});
  await run();
  const detail = await app.inject({
    url: "/api/deployments/" + envId + "/1",
    cookies: admin,
  });
  expect(detail.statusCode, detail.body).toBe(200);
  expect(
    detail.json<{ writes: { resourceId: string; status: string }[] }>().writes,
  ).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        resourceId: zone.managedNsgId,
        status: "skipped",
      }),
    ]),
  );
  expect(
    (
      await sql`select from arm_resource_write where environment_id=${envId} and (status<>'pending' or attempts>0)`.execute(
        db,
      )
    ).rows,
  ).toEqual([]);
});
