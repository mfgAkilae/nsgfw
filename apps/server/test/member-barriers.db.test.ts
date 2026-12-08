import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { sql, type RawBuilder } from "kysely";
import {
  armWriteWaits,
  confirmMemberBarriers,
  dueArmDeployments,
  dueArmDeploymentsQuery,
  heldMemberBarriers,
  prepareDeployment,
  sharedReadBudget,
  withDeploymentLease,
} from "@nsgfw/db";
import {
  onlyPeerWork,
  passedBarrierWaits,
} from "../../../packages/db/src/arm-write-waits.js";
import { azureEnvironmentAccess, azureRead, deploymentArm } from "@nsgfw/azure";
import {
  armSecurityRules,
  createTranslationSnapshot,
  versionWriteState,
  type NsgRule,
  type TranslationSnapshot,
} from "@nsgfw/engine";
import type { AddressObject, Zone } from "@nsgfw/model";
import type { DeploymentDetail } from "@nsgfw/model/deployments";
import { deploymentFixture } from "../../../packages/azure/test/deployment-fixture.js";
import { driftFixture } from "../../../packages/azure/test/drift-fixture.js";
import { fakeCredential } from "../../../packages/azure/test/inventory-fixture.js";
import {
  ruleBaseValues,
  translationValues,
} from "../../../packages/db/src/version-values.js";
import { publishVersion } from "../../../packages/db/src/versions.js";
import { publicationLock } from "../../../packages/db/src/deployment-plan.js";
import { peerTargetMovedQuery } from "../../../packages/db/src/arm-deployments.js";
import { armDeploymentJobs } from "../src/arm-deployment.js";
import {
  app,
  base,
  db,
  envId,
  inventory,
  options,
  schema,
  session,
  subscriptionId,
  tenantId,
  zone,
} from "./publication-fixture.js";

// Issue 221: a member-step boundary between groups of network interfaces is
// one barrier row. The worker confirms it once the writes before it have
// succeeded, and the writes after it wait the Settle time from there.

type HttpClient = NonNullable<Parameters<typeof azureRead>[2]>;
const actor = { id: randomUUID(), name: "Member barrier fixture" };
const network =
  "/subscriptions/" +
  subscriptionId +
  "/resourcegroups/test/providers/microsoft.network/";
const nicId = (name: string) => network + "networkinterfaces/" + name;
const asgId = (name: string) =>
  network + "applicationsecuritygroups/asg-" + name + "-estate";
const ips: Record<string, string> = {
  "vm-a1": "10.0.0.4",
  "vm-a2": "10.0.0.5",
  "vm-a3": "10.0.0.6",
  "vm-a4": "10.0.0.7",
  "vm-b1": "10.0.0.8",
};
const moved = ["vm-a1", "vm-a2", "vm-a3"];
const data: Zone = {
  ...zone,
  id: "data",
  name: "Data",
  subnetId: zone.vnetId + "/subnets/data",
  managedNsgId: network + "networksecuritygroups/nsg-data",
  prefixes: ["10.0.1.0/24"],
};
const snapshotInventory = {
  ...inventory,
  subnets: [zone, data].map((z) => ({
    id: z.subnetId,
    vnetId: z.vnetId,
    prefixes: z.prefixes,
    region: "eastus",
  })),
};
const first = createTranslationSnapshot(
  { ...base, zones: [zone, data] },
  snapshotInventory,
);

function rule(
  name: string,
  priority: number,
  source: string,
  port: number | "*",
  asg = true,
): NsgRule {
  return {
    name,
    description: "member barrier fixture",
    priority,
    source: [source],
    destination: ["*"],
    sourcePartition: asg ? ["asg", 1] : ["prefix", 4],
    destinationPartition: ["any"],
    origin: { kind: "rule", ruleId: name },
    access: "allow",
    protocol: port === "*" ? "*" : "Tcp",
    sourcePorts: "*",
    destinationPorts: port === "*" ? "*" : { from: port, to: port },
  };
}
const egress = rule("allow-out", 100, "10.0.0.0/24", "*", false);
type ManagedObject = Extract<AddressObject, { kind: "managedAsg" }>;
function object(id: string, members: string[]): ManagedObject {
  return {
    kind: "managedAsg",
    id,
    name: id,
    workloads: members.map((name) => ({
      kind: "nic" as const,
      id: nicId(name),
      name,
      vnetId: zone.vnetId,
      environmentId: envId,
      managedAsgId: asgId(id),
      addresses: [{ subnetId: zone.subnetId, address: ips[name] ?? "" }],
    })),
  };
}
/** Leaving blue only closes and joining green opens, both into data. The
 * NSG of the interfaces' own Zone references both ASGs, so every leave of
 * blue bounds every join of green. */
function version(blue: string[], green: string[]): TranslationSnapshot {
  return {
    ...first,
    base: {
      ...first.base,
      addresses: [object("blue", blue), object("green", green)],
    },
    nsgs: first.nsgs.map((n) =>
      n.zoneId === zone.id
        ? {
            ...n,
            inbound: [
              rule("blue-metrics", 101, asgId("blue"), 9100),
              rule("green-metrics", 102, asgId("green"), 9101),
              ...n.inbound,
            ],
            outbound: [egress, ...n.outbound],
          }
        : {
            ...n,
            inbound: [
              rule("blue-pg", 101, asgId("blue"), 5432),
              rule("green-sql", 102, asgId("green"), 1433),
              ...n.inbound,
            ],
          },
    ),
  };
}
const v1 = version(["vm-a1", "vm-a2", "vm-a3", "vm-b1"], ["vm-a4"]);
const v2 = version(["vm-b1"], ["vm-a1", "vm-a2", "vm-a3", "vm-a4"]);

async function publish(number: number, snapshot: TranslationSnapshot) {
  const setId = randomUUID();
  await db.transaction().execute(async (trx) => {
    await publicationLock.execute(trx);
    await sql`insert into user_preferences(tenant_id,object_id) values(${tenantId},${actor.id}) on conflict do nothing`.execute(
      trx,
    );
    await sql`insert into change_set(id,tenant_id,owner_id,base_version,revision) values(${setId},${tenantId},${actor.id},${number - 1},1)`.execute(
      trx,
    );
    await publishVersion(
      trx,
      number,
      actor,
      { setId, revision: 1, token: "test", description: "Member barriers" },
      ruleBaseValues(snapshot.base),
      [
        ...translationValues(snapshot),
        { kind: "setting", id: "settleSeconds", value: 1 },
      ],
      "0".repeat(64),
      snapshot,
      () => {},
    );
  });
}

/** A fake ARM estate whose NSGs, subnets and network interfaces match the
 * Deployed state without Managed ASGs. */
async function estate() {
  const fake = deploymentFixture(zone.subnetId);
  fake.control.visible = true;
  fake.control.synchronous = true;
  const deployed = versionWriteState(first);
  for (const z of [zone, data]) {
    const policy = deployed.nsgs.find((n) => n.zoneId === z.id);
    const subnet = deployed.subnets.find((s) => s.zoneId === z.id);
    if (!policy || !subnet) throw Error("Missing baseline");
    const baseline = {
      kind: "nsg",
      location: "eastus",
      rules: armSecurityRules(policy),
      tags: { "nsgfw-zone": z.id },
      flushConnection: false,
    };
    for (const [kind, id, value, state] of [
      ["nsg", z.managedNsgId, policy, baseline],
      ["subnet", z.subnetId, subnet, null],
    ] as const)
      await sql`insert into deployed_state(environment_id,kind,resource_id,value,arm_state) values(${envId},${kind},${id},${JSON.stringify(value)}::jsonb,${state && JSON.stringify(state)}::jsonb)
        on conflict(environment_id,kind,resource_id) do update set value=excluded.value,arm_state=excluded.arm_state`.execute(
        db,
      );
    fake.resources.set(z.subnetId, {
      id: z.subnetId,
      etag: '"subnet"',
      properties: {
        addressPrefix: z.prefixes[0],
        networkSecurityGroup: { id: z.managedNsgId },
        provisioningState: "Succeeded",
      },
    });
    fake.resources.set(z.managedNsgId, {
      id: z.managedNsgId,
      etag: '"before"',
      location: "eastus",
      tags: baseline.tags,
      properties: {
        securityRules: baseline.rules,
        provisioningState: "Succeeded",
        flushConnection: false,
      },
    });
  }
  for (const [name, ip] of Object.entries(ips))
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
              privateIPAddress: ip,
              privateIPAddressVersion: "IPv4",
              subnet: { id: zone.subnetId },
              applicationSecurityGroups: [],
            },
          },
        ],
      },
    });
  return fake;
}

function worker(
  fake: ReturnType<typeof deploymentFixture>,
  permissions: HttpClient = driftFixture(zone.subnetId).transport,
) {
  const budget = sharedReadBudget(db);
  return armDeploymentJobs(
    db,
    tenantId,
    azureEnvironmentAccess(
      tenantId,
      azureRead(fakeCredential, budget, permissions),
    ),
    deploymentArm(fakeCredential, budget, fake.transport),
    options.commitPrecheck,
  );
}
async function job() {
  return (
    await sql<{
      status: string;
      version: number;
      error: string | null;
    }>`select status,version,error from arm_deployment where environment_id=${envId}
    order by version desc limit 1`.execute(db)
  ).rows[0];
}
async function deploy(jobs: ReturnType<typeof worker>, number: number) {
  await expect
    .poll(
      async () => {
        await jobs.deploy(tenantId, envId);
        return job();
      },
      { timeout: 25000, interval: 100 },
    )
    .toMatchObject({ version: number, status: "deployed" });
}
async function rows(number: number) {
  return (
    await sql<{
      id: string;
      kind: string;
      status: string;
      position: number;
      started: Date | null;
      succeeded: Date | null;
      dependencies: {
        id: string;
        wait: string;
        seconds: number;
        version?: number;
      }[];
    }>`select id,kind,status,position,retry_started_at started,succeeded_at succeeded,dependencies from arm_resource_write
      where environment_id=${envId} and version=${number} order by position,id`.execute(
      db,
    )
  ).rows;
}
const methods = (fake: ReturnType<typeof deploymentFixture>) =>
  fake.history
    .filter((h) => h.method !== "GET")
    .map((h) => h.method + " " + h.id.toLowerCase());
const nic = (step: 1 | 2, name: string) =>
  "nic" + String(step) + ":" + nicId(name).toLowerCase();

/** Deploys Version 1 and plans Version 2 up to its first member step. */
async function firstStep() {
  const fake = await estate();
  const jobs = worker(fake);
  await publish(1, v1);
  await deploy(jobs, 1);
  fake.history.length = 0;
  await publish(2, v2);
  await jobs.deploy(tenantId, envId);
  return { fake, jobs };
}

it("writes the leaves of a tier, confirms their barrier and joins a Settle time after the last leave", async () => {
  const { fake, jobs } = await firstStep();
  const planned = await rows(2);
  const barrier = planned.find((w) => w.kind === "memberBarrier");
  if (!barrier) throw Error("No barrier row");
  expect(barrier.id).toMatch(/^barrier:[0-9a-f]{32}$/);
  expect(barrier.dependencies.map((d) => [d.id, d.wait, d.seconds])).toEqual(
    moved.map((name) => [nic(1, name), "succeeded", 0]),
  );
  expect(
    planned
      .filter((w) => w.id.startsWith("nic2:"))
      .map((w) =>
        // Version 1's membership writes add a Settle time barrier of their own.
        w.dependencies
          .filter((d) => d.version === undefined)
          .map((d) => [d.id, d.wait, d.seconds]),
      ),
  ).toEqual(moved.map(() => [[barrier.id, "settle", 1]]));
  await deploy(jobs, 2);
  const sent = methods(fake);
  expect(sent.slice(0, 3).sort()).toEqual(
    moved.map((name) => "PUT " + nicId(name)).sort(),
  );
  expect(sent.slice(3).sort()).toEqual(
    moved.map((name) => "PUT " + nicId(name)).sort(),
  );
  const done = await rows(2);
  const leaves = done.filter((w) => w.id.startsWith("nic1:"));
  const joins = done.filter((w) => w.id.startsWith("nic2:"));
  const last = Math.max(...leaves.map((w) => w.succeeded?.getTime() ?? 0));
  expect(
    done.find((w) => w.kind === "memberBarrier")?.succeeded?.getTime(),
  ).toBe(last);
  for (const join of joins)
    expect((join.started?.getTime() ?? 0) - last).toBeGreaterThanOrEqual(1000);

  const cookies = await session(randomUUID());
  const response = await app.inject({
    url: "/api/deployments/" + envId + "/2",
    cookies,
  });
  expect(response.statusCode).toBe(200);
  const view = response.json<DeploymentDetail>();
  // The barrier is listed with the writes before it, but it is no write.
  expect(view.totalWrites).toBe(6);
  expect(view.confirmedWrites).toBe(6);
  expect(
    view.writes.map((w) => [
      w.kind,
      w.dependencies.filter((d) => d.version === undefined).length,
    ]),
  ).toEqual([
    ["updateNic", 0],
    ["updateNic", 0],
    ["updateNic", 0],
    ["memberBarrier", 3],
    ["updateNic", 1],
    ["updateNic", 1],
    ["updateNic", 1],
  ]);
}, 60000);

it("starts the Settle time after a confirmed barrier again when a new worker takes over", async () => {
  const fake = await estate();
  const jobs = worker(fake);
  await publish(1, v1);
  await deploy(jobs, 1);
  fake.history.length = 0;
  await publish(2, v2);
  await expect
    .poll(
      async () => {
        await jobs.deploy(tenantId, envId);
        return (await rows(2)).find((w) => w.kind === "memberBarrier")?.status;
      },
      { timeout: 25000, interval: 100 },
    )
    .toBe("confirmed");
  expect(methods(fake)).toHaveLength(3);
  // The joins' Settle time after the barrier passes while no worker runs.
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const restarted = worker(fake);
  await deploy(restarted, 2);
  expect(methods(fake)).toHaveLength(6);
  const {
    rows: [{ floor } = { floor: new Date(0) }],
  } = await sql<{
    floor: Date;
  }>`select settle_from floor from arm_deployment where environment_id=${envId} and version=2`.execute(
    db,
  );
  const done = await rows(2);
  const barrier = done.find((w) => w.kind === "memberBarrier");
  expect(floor.getTime()).toBeGreaterThan(
    (barrier?.succeeded?.getTime() ?? 0) + 1000,
  );
  for (const join of done.filter((w) => w.id.startsWith("nic2:")))
    expect(
      (join.started?.getTime() ?? 0) - floor.getTime(),
    ).toBeGreaterThanOrEqual(1000);
}, 60000);

it("runs a plan that still states its member-step boundary as one edge per pair", async () => {
  const { fake, jobs } = await firstStep();
  // A worker before migration 053 stored the boundary as edges.
  const leaves = moved.map((name) => ({
    id: nic(1, name),
    wait: "settle",
    crossings: [],
    seconds: 1,
  }));
  await sql`delete from arm_resource_write where environment_id=${envId} and version=2 and kind='memberBarrier'`.execute(
    db,
  );
  await sql`update arm_resource_write set dependencies=${JSON.stringify(leaves)}::jsonb
    where environment_id=${envId} and version=2 and id like 'nic2:%'`.execute(
    db,
  );
  await deploy(jobs, 2);
  expect(methods(fake)).toHaveLength(6);
  const done = await rows(2);
  const last = Math.max(
    ...done
      .filter((w) => w.id.startsWith("nic1:"))
      .map((w) => w.succeeded?.getTime() ?? 0),
  );
  for (const join of done.filter((w) => w.id.startsWith("nic2:")))
    expect((join.started?.getTime() ?? 0) - last).toBeGreaterThanOrEqual(1000);
}, 60000);

it("holds the barrier and the writes after it when a write before it fails", async () => {
  const fake = await estate();
  const jobs = worker(fake);
  await publish(1, v1);
  await deploy(jobs, 1);
  fake.history.length = 0;
  await publish(2, v2);
  await withDeploymentLease(db, tenantId, envId, (conn, guard) =>
    prepareDeployment(conn, tenantId, envId, guard, new Date().toISOString()),
  );
  await sql`update arm_resource_write set status='failed',error='ARM write failed.'
    where environment_id=${envId} and version=2 and id=${nic(1, "vm-a2")}`.execute(
    db,
  );
  await expect
    .poll(
      async () => {
        await jobs.deploy(tenantId, envId);
        return job();
      },
      { timeout: 25000, interval: 100 },
    )
    .toMatchObject({
      version: 2,
      status: "failed",
      error: "ARM write failed.",
    });
  expect(methods(fake).sort()).toEqual(
    ["PUT " + nicId("vm-a1"), "PUT " + nicId("vm-a3")].sort(),
  );
  expect(
    (await rows(2))
      .filter((w) => w.kind === "memberBarrier" || w.id.startsWith("nic2:"))
      .map((w) => w.status),
  ).toEqual(["pending", "pending", "pending", "pending"]);
}, 60000);

it("passes the Settle time of a barrier whose writes before it succeeded on to the Version that supersedes it", async () => {
  const fake = await estate();
  const jobs = worker(fake);
  await publish(1, v1);
  await deploy(jobs, 1);
  // Version 1's writes are long past their Settle time.
  await sql`update arm_resource_write set confirmed_at=confirmed_at-interval '1 hour',succeeded_at=succeeded_at-interval '1 hour'
    where environment_id=${envId} and version=1`.execute(db);
  fake.history.length = 0;
  await publish(2, v2);
  await withDeploymentLease(db, tenantId, envId, (conn, guard) =>
    prepareDeployment(conn, tenantId, envId, guard, new Date().toISOString()),
  );
  // Every leave succeeded, but no worker confirmed the barrier yet. A worker
  // restart moved the start of the Settle time to later.
  await sql`update arm_resource_write set status='confirmed',confirmed_at=now(),succeeded_at=now()
    where environment_id=${envId} and version=2 and id like 'nic1:%'`.execute(
    db,
  );
  const {
    rows: [{ floor } = { floor: new Date(0) }],
  } = await sql<{
    floor: Date;
  }>`update arm_deployment set settle_from=now()+interval '1 hour' where environment_id=${envId} and version=2
    returning settle_from floor`.execute(db);
  expect((await rows(2)).find((w) => w.kind === "memberBarrier")?.status).toBe(
    "pending",
  );
  await publish(3, v2);
  const sends = async (jobs: ReturnType<typeof worker>) => {
    const until = Date.now() + 2500;
    while (Date.now() < until) {
      await jobs.deploy(tenantId, envId);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return methods(fake);
  };
  expect(await sends(jobs)).toEqual([]);
  expect(await job()).toMatchObject({ version: 3, status: "running" });
  const superseded = await rows(2);
  const barrier = superseded.find((w) => w.kind === "memberBarrier");
  expect(barrier?.status).toBe("confirmed");
  expect(barrier?.succeeded?.getTime()).toBe(
    Math.max(
      ...superseded
        .filter((w) => w.id.startsWith("nic1:"))
        .map((w) => w.succeeded?.getTime() ?? 0),
    ),
  );
  const nics = (await rows(3))
    .filter((w) => w.kind === "updateNic")
    .map((w) => w.id);
  const inherited = (await armWriteWaits(db, tenantId, envId, 3, nics)).filter(
    (wait) => wait.dependencyVersion === 2,
  );
  expect(new Set(inherited.map((wait) => wait.writeId))).toEqual(new Set(nics));
  for (const wait of inherited)
    expect(wait.readyAt?.getTime()).toBeGreaterThanOrEqual(
      floor.getTime() + 1000,
    );
  // A worker restart keeps the floor.
  expect(await sends(worker(fake))).toEqual([]);
}, 60000);

it("passes the Settle time of the writes before a barrier that succeeded on to the Version that supersedes it while others did not", async () => {
  const fake = await estate();
  const jobs = worker(fake);
  await publish(1, v1);
  await deploy(jobs, 1);
  await sql`update arm_resource_write set confirmed_at=confirmed_at-interval '1 hour',succeeded_at=succeeded_at-interval '1 hour'
    where environment_id=${envId} and version=1`.execute(db);
  fake.history.length = 0;
  await publish(2, v2);
  await withDeploymentLease(db, tenantId, envId, (conn, guard) =>
    prepareDeployment(conn, tenantId, envId, guard, new Date().toISOString()),
  );
  // One leave succeeded, the others were not sent. As with one edge per
  // pair, its Settle time counts from Version 2's floor.
  await sql`update arm_resource_write set status='confirmed',confirmed_at=now(),succeeded_at=now()
    where environment_id=${envId} and version=2 and id=${nic(1, "vm-a1")}`.execute(
    db,
  );
  const {
    rows: [{ floor } = { floor: new Date(0) }],
  } = await sql<{
    floor: Date;
  }>`update arm_deployment set settle_from=now()+interval '1 hour' where environment_id=${envId} and version=2
    returning settle_from floor`.execute(db);
  await publish(3, v2);
  const sends = async (jobs: ReturnType<typeof worker>) => {
    const until = Date.now() + 2500;
    while (Date.now() < until) {
      await jobs.deploy(tenantId, envId);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return methods(fake);
  };
  expect(await sends(jobs)).toEqual([]);
  expect(await job()).toMatchObject({ version: 3, status: "running" });
  expect(
    (await rows(2))
      .filter((w) => w.kind === "memberBarrier" || w.id.startsWith("nic1:"))
      .map((w) => [w.id, w.status]),
  ).toEqual([
    ...moved.map((name) => [
      nic(1, name),
      name === "vm-a1" ? "confirmed" : "superseded",
    ]),
    [expect.stringMatching(/^barrier:/), "superseded"],
  ]);
  const nics = (await rows(3))
    .filter((w) => w.kind === "updateNic")
    .map((w) => w.id);
  const inherited = (await armWriteWaits(db, tenantId, envId, 3, nics)).filter(
    (wait) => wait.dependencyVersion === 2,
  );
  expect(new Set(inherited.map((wait) => wait.writeId))).toEqual(new Set(nics));
  for (const wait of inherited) {
    expect(wait.dependencyId).toBe(nic(1, "vm-a1"));
    expect(wait.readyAt?.getTime()).toBeGreaterThanOrEqual(
      floor.getTime() + 1000,
    );
  }
  // A worker restart keeps the floor.
  expect(await sends(worker(fake))).toEqual([]);
}, 60000);

it("passes on only the writes before a barrier that a write after it still waits for, and only those writes after it", async () => {
  await publish(1, v1);
  await sql`update arm_deployment set settle_from=now()-interval '1 hour' where environment_id=${envId} and version=1`.execute(
    db,
  );
  const barrierId = "barrier:" + "3".repeat(32);
  const insert = (
    position: number,
    id: string,
    kind: string,
    dependencies: unknown[],
    succeeded?: number,
  ) =>
    sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,dependencies,scopes,status,confirmed_at,succeeded_at)
      values(${envId},1,${id},${position},${id},${kind},${JSON.stringify(dependencies)}::jsonb,'[]',
        ${succeeded === undefined ? "pending" : "confirmed"},now()-${succeeded ?? null}::int*interval '1 second',now()-${succeeded ?? null}::int*interval '1 second')`.execute(
      db,
    );
  // Three writes before it succeeded 30, 50 and 200 seconds ago, one did not.
  const before = moved.map((name) => nic(1, name)).concat(nic(1, "vm-a4"));
  for (const [index, id] of before.entries())
    await insert(index, id, "updateNic", [], [30, 50, 200][index]);
  await insert(
    4,
    barrierId,
    "memberBarrier",
    before.map((id) => ({ id, wait: "succeeded", crossings: [], seconds: 0 })),
  );
  // The writes after it wait 10 and 100 seconds.
  const after = [nic(2, "vm-p1"), nic(2, "vm-p2")];
  for (const [index, id] of after.entries())
    await insert(5 + index, id, "updateNic", [
      {
        id: barrierId,
        wait: "settle",
        crossings: [],
        seconds: [10, 100][index],
      },
    ]);
  const passed = await passedBarrierWaits(
    db,
    tenantId,
    envId,
    1,
    after.concat(barrierId),
  );
  expect(new Set(passed.before.map((w) => [w.id, w.version].join()))).toEqual(
    new Set(before.slice(0, 2).map((id) => [id, 1].join())),
  );
  expect(passed.after).toEqual([
    { writeId: after[1], wait: "settle", seconds: 100 },
  ]);
}, 60000);

/** An Environment of another subscription, a copy of this one. */
async function peerEnvironment() {
  const peer = randomUUID();
  const own = await db
    .selectFrom("environment")
    .selectAll()
    .where("id", "=", envId)
    .executeTakeFirstOrThrow();
  await db
    .insertInto("environment")
    .values({
      ...own,
      id: peer,
      name: "Peer",
      scope: JSON.stringify({
        kind: "subscriptions",
        subscriptionIds: [randomUUID()],
      }),
    })
    .execute();
  return peer;
}

it("holds a barrier on the writes before it in another Environment, releases its lease and shows it there as one member-step boundary", async () => {
  await publish(1, v1);
  // The writes after the barrier and the barrier are rows of a peer
  // Environment; the writes before it are rows of this one.
  const peer = await peerEnvironment();
  const target = (name: string) => ({ nicId: nicId(name), asgs: [] });
  const barrierId = "barrier:" + "1".repeat(32);
  const leaves = moved.map((name) => nic(1, name));
  await sql`insert into arm_deployment(environment_id,version) values(${peer},1)`.execute(
    db,
  );
  await sql`update arm_deployment set status=case when environment_id=${peer} then 'waiting' else 'running' end,
    prechecked=true,plan_version=1,settle_from=now() where version=1 and environment_id in (${envId},${peer})`.execute(
    db,
  );
  const insert = (
    environment: string,
    position: number,
    id: string,
    kind: string,
    dependencies: unknown[],
  ) =>
    sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,dependencies,scopes)
      values(${environment},1,${id},${position},${id.startsWith("nic") ? id.slice(5) : id},${kind},${JSON.stringify(dependencies)}::jsonb,'[]')`.execute(
      db,
    );
  for (const [index, name] of moved.entries())
    await insert(envId, index, nic(1, name), "updateNic", []);
  await insert(
    peer,
    0,
    barrierId,
    "memberBarrier",
    moved.map((name) => ({
      id: nic(1, name),
      wait: "succeeded",
      crossings: [],
      seconds: 0,
      peerEnvironment: envId,
      peerResource: nicId(name).toLowerCase(),
      peerTarget: target(name),
    })),
  );
  const joins = ["vm-p1", "vm-p2", "vm-p3"].map((name) => nic(2, name));
  for (const [index, id] of joins.entries())
    await insert(peer, index + 1, id, "updateNic", [
      { id: barrierId, wait: "settle", crossings: [], seconds: 60 },
    ]);

  const onlyPeer = async () =>
    (
      await sql<{
        only: boolean;
      }>`select ${onlyPeerWork(tenantId)} as only from arm_deployment d where d.environment_id=${peer} and d.version=1`.execute(
        db,
      )
    ).rows[0]?.only;
  const due = async () =>
    (await dueArmDeployments(db, tenantId)).some((e) => e.id === peer);
  const waits = await armWriteWaits(db, tenantId, peer, 1, [barrierId]);
  expect(waits.map((w) => [w.dependencyId, w.readyAt])).toEqual(
    leaves.map((id) => [id, null]),
  );
  // Only peer work is left, so the peer Environment releases its lease.
  expect(await onlyPeer()).toBe(true);
  expect(await due()).toBe(false);

  const cookies = await session(randomUUID());
  const view = async () => {
    const response = await app.inject({
      url: "/api/deployments/" + envId + "/1",
      cookies,
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json<DeploymentDetail>();
  };
  // Each write before it shows the barrier once, by its kind.
  expect((await view()).writes.map((w) => w.waitingWrites)).toEqual(
    leaves.map(() => [
      {
        environmentId: peer,
        version: 1,
        resourceId: barrierId,
        kind: "memberBarrier",
      },
    ]),
  );

  // Two of the writes before it succeeded.
  const confirm = (name: string, seconds: number) =>
    sql`insert into deployed_member(environment_id,kind,resource_id,value,arm_state,confirmed_at)
      values(${envId},'nic',${nicId(name)},${JSON.stringify(target(name))}::jsonb,'{}',now()-${seconds}*interval '1 second')`.execute(
      db,
    );
  await confirm("vm-a1", 30);
  await confirm("vm-a2", 20);
  await sql`update arm_resource_write set status='confirmed',confirmed_at=now() where environment_id=${envId} and id=any(${[nic(1, "vm-a1"), nic(1, "vm-a2")]}::text[])`.execute(
    db,
  );
  expect(
    (await armWriteWaits(db, tenantId, peer, 1, [barrierId])).map(
      (w) => w.dependencyId,
    ),
  ).toEqual([nic(1, "vm-a3")]);
  expect(await onlyPeer()).toBe(true);
  expect(
    (await confirmMemberBarriers(tenantId, peer, 1, [barrierId]).execute(db))
      .rows,
  ).toEqual([]);
  expect((await view()).writes.map((w) => w.waitingWrites?.length)).toEqual([
    0, 0, 1,
  ]);

  // The last one succeeded: the barrier is confirmed as of it.
  await confirm("vm-a3", 10);
  expect(await onlyPeer()).toBe(false);
  expect(await due()).toBe(true);
  await confirmMemberBarriers(tenantId, peer, 1, [barrierId]).execute(db);
  const {
    rows: [barrier],
  } = await sql<{
    status: string;
    succeeded: Date;
    proof: Date;
  }>`select status,succeeded_at succeeded,(select max(confirmed_at) from deployed_member where environment_id=${envId}) proof
    from arm_resource_write where environment_id=${peer} and id=${barrierId}`.execute(
    db,
  );
  expect(barrier?.status).toBe("confirmed");
  expect(barrier?.succeeded.getTime()).toBe(barrier?.proof.getTime());
  const after = await armWriteWaits(db, tenantId, peer, 1, joins);
  expect(after.map((w) => w.writeId)).toEqual(joins);
  for (const wait of after)
    expect(wait.readyAt?.getTime()).toBeGreaterThanOrEqual(
      (barrier?.succeeded.getTime() ?? 0) + 60000,
    );
  expect((await view()).writes.map((w) => w.waitingWrites)).toEqual(
    leaves.map(() => []),
  );
}, 60000);

it("plans the scheduler's query below the JIT threshold while an Environment waits for a peer", async () => {
  await publish(1, v1);
  const peer = await peerEnvironment();
  const barrierId = "barrier:" + "7".repeat(32);
  const before = nic(1, "vm-a1");
  await sql`insert into arm_deployment(environment_id,version) values(${peer},1)`.execute(
    db,
  );
  await sql`update arm_deployment set status=case when environment_id=${peer} then 'waiting' else 'running' end,
    prechecked=true,plan_version=1,settle_from=now() where version=1 and environment_id in (${envId},${peer})`.execute(
    db,
  );
  await sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,dependencies,scopes)
    values(${envId},1,${before},0,${nicId("vm-a1").toLowerCase()},'updateNic','[]','[]'),
      (${peer},1,${barrierId},0,${barrierId},'memberBarrier',${JSON.stringify([
        {
          id: before,
          wait: "succeeded",
          crossings: [],
          seconds: 0,
          peerEnvironment: envId,
          peerResource: nicId("vm-a1").toLowerCase(),
          peerTarget: { nicId: nicId("vm-a1"), asgs: [] },
        },
      ])}::jsonb,'[]'),
      (${peer},1,${nic(2, "vm-p1")},1,${nicId("vm-p1").toLowerCase()},'updateNic',${JSON.stringify(
        [{ id: barrierId, wait: "settle", crossings: [], seconds: 60 }],
      )}::jsonb,'[]')`.execute(db);
  // Without statistics the planner takes the Environment table for a few
  // hundred rows. The peer lease check of each waiting Deployment must not
  // be counted once for each of them: above jit_above_cost PostgreSQL
  // compiles the query on every call, which took longer than the runtime's
  // statement timeout on CI runners.
  const {
    rows: [plan],
  } = await sql<{
    "QUERY PLAN": [{ Plan: { "Total Cost": number } }];
  }>`explain (format json) ${dueArmDeploymentsQuery(tenantId)}`.execute(db);
  const {
    rows: [jit],
  } = await sql<{
    cost: number;
  }>`select current_setting('jit_above_cost')::float8 as cost`.execute(db);
  expect(plan?.["QUERY PLAN"][0].Plan["Total Cost"]).toBeLessThan(
    jit?.cost ?? 0,
  );
  expect((await dueArmDeployments(db, tenantId)).map((e) => e.id)).toEqual([
    envId,
  ]);
}, 60000);

it("holds the writes after a confirmed barrier like an edge while the network interface before it in another Environment has Drift, a write in flight or an open Handover", async () => {
  await publish(1, v1);
  const peer = await peerEnvironment();
  const resource = nicId("vm-a1").toLowerCase();
  const before = nic(1, "vm-a1");
  const target = { nicId: nicId("vm-a1"), asgs: [] };
  const barrierId = "barrier:" + "2".repeat(32);
  await sql`insert into arm_deployment(environment_id,version) values(${peer},1)`.execute(
    db,
  );
  await sql`update arm_deployment set status='running',prechecked=true,plan_version=1,settle_from=now()-interval '1 hour'
    where version=1 and environment_id in (${envId},${peer})`.execute(db);
  const insert = (
    environment: string,
    position: number,
    id: string,
    kind: string,
    dependencies: unknown[],
    status = "pending",
  ) =>
    sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,dependencies,scopes,status)
      values(${environment},1,${id},${position},${id.startsWith("overwrite/") ? resource : id.startsWith("nic") ? id.slice(5) : id},${kind},${JSON.stringify(dependencies)}::jsonb,'[]',${status})`.execute(
      db,
    );
  const edge = (wait: string, seconds: number) => ({
    id: before,
    wait,
    crossings: [],
    seconds,
    peerEnvironment: envId,
    peerResource: resource,
    peerTarget: target,
  });
  await insert(envId, 0, before, "updateNic", []);
  await insert(peer, 0, barrierId, "memberBarrier", [edge("succeeded", 0)]);
  // x waits for the write before through the barrier, y through an edge.
  const x = nic(2, "vm-p1"),
    y = nic(2, "vm-p2");
  await insert(peer, 1, x, "updateNic", [
    { id: barrierId, wait: "settle", crossings: [], seconds: 60 },
  ]);
  await insert(peer, 2, y, "updateNic", [edge("settle", 60)]);
  await sql`insert into deployed_member(environment_id,kind,resource_id,value,arm_state,confirmed_at)
    values(${envId},'nic',${nicId("vm-a1")},${JSON.stringify(target)}::jsonb,'{}',now()-interval '10 minutes')`.execute(
    db,
  );
  await sql`update arm_resource_write set status='confirmed',confirmed_at=now()-interval '10 minutes',succeeded_at=now()-interval '10 minutes'
    where environment_id=${envId} and id=${before}`.execute(db);
  expect(
    (await confirmMemberBarriers(tenantId, peer, 1, [barrierId]).execute(db))
      .rows,
  ).toHaveLength(1);

  const held = async () =>
    (await armWriteWaits(db, tenantId, peer, 1, [x, y])).map((w) => [
      w.writeId,
      w.readyAt,
    ]);
  const onlyPeer = async () =>
    (
      await sql<{
        only: boolean;
      }>`select ${onlyPeerWork(tenantId)} as only from arm_deployment d where d.environment_id=${peer} and d.version=1`.execute(
        db,
      )
    ).rows[0]?.only;
  expect(await held()).toEqual([]);
  expect(await onlyPeer()).toBe(false);

  // Membership Drift of the network interface before them.
  await sql`insert into resource_drift(environment_id,kind,resource_id,baseline,differences,detected_at,checked_at,source)
    values(${envId},'nic',${resource},'{}','[]',now(),now(),'poll')`.execute(
    db,
  );
  expect(await held()).toEqual([
    [x, null],
    [y, null],
  ]);
  // The peer Environment releases its lease as it does for the edge.
  expect(await onlyPeer()).toBe(true);
  // The worker reads the barriers it holds once per sweep, and the writes
  // after them wait without reading the writes before them again.
  const sweep = await heldMemberBarriers(db, tenantId, peer);
  expect(sweep).toEqual([
    {
      version: 1,
      id: barrierId,
      peerEnvironment: envId,
      peerResource: resource,
      peerWrite: before,
      provenAt: expect.any(String) as string,
    },
  ]);
  expect(
    (await armWriteWaits(db, tenantId, peer, 1, [x], false, sweep)).map(
      (w) => w.readyAt,
    ),
  ).toEqual([null]);
  expect(await armWriteWaits(db, tenantId, peer, 1, [x], false, [])).toEqual(
    [],
  );
  await sql`delete from resource_drift where environment_id=${envId}`.execute(
    db,
  );
  expect(await held()).toEqual([]);
  expect(await heldMemberBarriers(db, tenantId, peer)).toEqual([]);
  // The Drift poll that finds the network interface repaired confirms it
  // again. The barrier, like the edge, waits a Settle time from there.
  const reconfirm = async (at: RawBuilder<unknown>) =>
    (
      await sql<{
        at: Date;
      }>`update deployed_member set confirmed_at=${at} where environment_id=${envId} returning confirmed_at at`.execute(
        db,
      )
    ).rows[0]?.at ?? new Date(0);
  const settled = new Date((await reconfirm(sql`now()`)).getTime() + 60000);
  expect(await held()).toEqual([
    [x, settled],
    [y, settled],
  ]);
  expect(await onlyPeer()).toBe(false);
  // The worker's sweep carries that new start, so its check before a write
  // holds it as the send permit does.
  const restarted = await heldMemberBarriers(db, tenantId, peer);
  expect(
    (await armWriteWaits(db, tenantId, peer, 1, [x], false, restarted)).map(
      (w) => w.readyAt,
    ),
  ).toEqual([settled]);
  await reconfirm(sql`now()-interval '2 minutes'`);
  expect(await held()).toEqual([]);

  // A membership Overwrite of that network interface in flight.
  const overwrite = "overwrite/" + randomUUID();
  await insert(envId, 1, overwrite, "updateNic", [], "inflight");
  expect(await held()).toEqual([
    [x, null],
    [y, null],
  ]);
  await sql`update arm_resource_write set status='confirmed',confirmed_at=now() where id=${overwrite}`.execute(
    db,
  );
  expect(await held()).toEqual([]);

  // A recovery Handover of that Environment nobody confirmed yet.
  await sql`insert into recovery_handover(environment_id,previous_instance,previous_instances,new_instance,copied_through)
    values(${envId},${randomUUID()},array[${randomUUID()}]::uuid[],${randomUUID()},1)`.execute(
    db,
  );
  expect(await held()).toEqual([
    [x, null],
    [y, null],
  ]);
  await sql`update recovery_handover set confirmed_at=now() where environment_id=${envId}`.execute(
    db,
  );
  expect(await held()).toEqual([]);

  // The other Environment writes that network interface's next member step.
  // The edge waits for a target Azure no longer holds; the barrier compared
  // its target once and waits only a Settle time from the new confirmation.
  await sql`update deployed_member set value=${JSON.stringify({ ...target, asgs: [asgId("green")] })}::jsonb
    where environment_id=${envId}`.execute(db);
  const next = new Date((await reconfirm(sql`now()`)).getTime() + 60000);
  expect(await held()).toEqual([
    [x, next],
    [y, null],
  ]);
  await reconfirm(sql`now()-interval '2 minutes'`);
  expect(await held()).toEqual([[y, null]]);
}, 60000);

it("ends a Deployment as failed when one of its writes fails while 2,000 writes wait behind a barrier another Environment holds again", async () => {
  await publish(1, v1);
  const peer = await peerEnvironment();
  const resource = nicId("vm-a1").toLowerCase();
  const before = nic(1, "vm-a1");
  const target = { nicId: nicId("vm-a1"), asgs: [] };
  const barrierId = "barrier:" + "4".repeat(32);
  const failed = nic(1, "vm-p0");
  await sql`insert into arm_deployment(environment_id,version) values(${peer},1)`.execute(
    db,
  );
  await sql`update arm_deployment set status='running',prechecked=true,plan_version=1,settle_from=now()-interval '1 hour'
    where version=1 and environment_id in (${envId},${peer})`.execute(db);
  await sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,dependencies,scopes,status,confirmed_at,succeeded_at)
    values(${envId},1,${before},0,${resource},'updateNic','[]','[]','confirmed',now()-interval '10 minutes',now()-interval '10 minutes'),
      (${peer},1,${barrierId},0,${barrierId},'memberBarrier',${JSON.stringify([
        {
          id: before,
          wait: "succeeded",
          crossings: [],
          seconds: 0,
          peerEnvironment: envId,
          peerResource: resource,
          peerTarget: target,
        },
      ])}::jsonb,'[]','confirmed',now()-interval '10 minutes',now()-interval '10 minutes')`.execute(
    db,
  );
  await sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,dependencies,scopes)
    select ${peer}::uuid,1,'nic2:'||r.id,i,r.id,'updateNic',${JSON.stringify([
      { id: barrierId, wait: "settle", crossings: [], seconds: 60 },
    ])}::jsonb,'[]'
    from generate_series(1,2000) i cross join lateral (select ${network}||'networkinterfaces/vm-p'||i id) r`.execute(
    db,
  );
  await sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,dependencies,scopes,status,error)
    values(${peer},1,${failed},2001,${nicId("vm-p0")},'updateNic','[]','[]','failed','ARM write failed.')`.execute(
    db,
  );
  // Membership Drift of the network interface before the barrier holds it again.
  await sql`insert into deployed_member(environment_id,kind,resource_id,value,arm_state,confirmed_at)
    values(${envId},'nic',${nicId("vm-a1")},${JSON.stringify(target)}::jsonb,'{}',now()-interval '10 minutes')`.execute(
    db,
  );
  await sql`insert into resource_drift(environment_id,kind,resource_id,baseline,differences,detected_at,checked_at,source)
    values(${envId},'nic',${resource},'{}','[]',now(),now(),'poll')`.execute(
    db,
  );
  await sql`analyze arm_resource_write`.execute(db);

  // The worker's check whether the writes have ended runs within the
  // runtime's statement timeout, so the failure ends the Deployment.
  const fake = await estate();
  await worker(fake).deploy(tenantId, peer);
  expect(
    (
      await sql<{
        status: string;
        error: string | null;
      }>`select status,error from arm_deployment where environment_id=${peer} and version=1`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ status: "failed", error: "ARM write failed." }]);
  expect(methods(fake)).toEqual([]);
  expect(
    (
      await sql<{
        count: number;
      }>`select count(*)::int count from arm_resource_write where environment_id=${peer} and status='pending'`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ count: 2000 }]);
}, 90000);

it("names the first write before a confirmed barrier, in the order the barrier lists them, that holds it again", async () => {
  await publish(1, v1);
  const peer = await peerEnvironment();
  const [first, second] = ["vm-a1", "vm-a2"].map((name) => ({
    id: nic(1, name),
    resource: nicId(name).toLowerCase(),
    target: { nicId: nicId(name), asgs: [] },
  }));
  if (!first || !second) throw Error("Missing writes");
  await sql`insert into arm_deployment(environment_id,version) values(${peer},1)`.execute(
    db,
  );
  await sql`update arm_deployment set status='running',prechecked=true,plan_version=1,settle_from=now()-interval '1 hour'
    where version=1 and environment_id in (${envId},${peer})`.execute(db);
  const before = (write: typeof first) => ({
    id: write.id,
    wait: "succeeded",
    crossings: [],
    seconds: 0,
    peerEnvironment: envId,
    peerResource: write.resource,
    peerTarget: write.target,
  });
  // Both barriers wait for both writes, listed in the opposite order.
  const barriers = [
    { id: "barrier:" + "5".repeat(32), befores: [first, second] },
    { id: "barrier:" + "6".repeat(32), befores: [second, first] },
  ];
  for (const [index, write] of [first, second].entries()) {
    await sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,dependencies,scopes,status,confirmed_at,succeeded_at)
      values(${envId},1,${write.id},${index},${write.resource},'updateNic','[]','[]','confirmed',now()-interval '10 minutes',now()-interval '10 minutes')`.execute(
      db,
    );
    await sql`insert into deployed_member(environment_id,kind,resource_id,value,arm_state,confirmed_at)
      values(${envId},'nic',${write.target.nicId},${JSON.stringify(write.target)}::jsonb,'{}',now()-interval '10 minutes')`.execute(
      db,
    );
  }
  for (const [index, barrier] of barriers.entries()) {
    await sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,dependencies,scopes,status,confirmed_at,succeeded_at)
      values(${peer},1,${barrier.id},${2 * index},${barrier.id},'memberBarrier',${JSON.stringify(barrier.befores.map(before))}::jsonb,'[]',
        'confirmed',now()-interval '10 minutes',now()-interval '10 minutes')`.execute(
      db,
    );
    await sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,dependencies,scopes)
      values(${peer},1,${nic(2, "vm-p" + String(index))},${2 * index + 1},${nicId("vm-p" + String(index))},'updateNic',
        ${JSON.stringify([{ id: barrier.id, wait: "settle", crossings: [], seconds: 60 }])}::jsonb,'[]')`.execute(
      db,
    );
  }
  // Membership Drift on both writes before them.
  for (const write of [second, first])
    await sql`insert into resource_drift(environment_id,kind,resource_id,baseline,differences,detected_at,checked_at,source)
      values(${envId},'nic',${write.resource},'{}','[]',now(),now(),'poll')`.execute(
      db,
    );
  expect(
    (await heldMemberBarriers(db, tenantId, peer))
      .map((h) => [h.id, h.peerWrite])
      .sort(),
  ).toEqual(barriers.map((b) => [b.id, b.befores[0]?.id]));
}, 60000);

it("shows a confirmed barrier that a write before it in another Environment holds again in both Deployments, with the reason and that write", async () => {
  await publish(1, v1);
  const peer = await peerEnvironment();
  const resource = nicId("vm-a1").toLowerCase();
  const before = nic(1, "vm-a1");
  const target = { nicId: nicId("vm-a1"), asgs: [] };
  const barrierId = "barrier:" + "3".repeat(32);
  await sql`insert into arm_deployment(environment_id,version) values(${peer},1)`.execute(
    db,
  );
  await sql`update arm_deployment set status='running',prechecked=true,plan_version=1,settle_from=now()-interval '1 hour'
    where version=1 and environment_id in (${envId},${peer})`.execute(db);
  const insert = (
    environment: string,
    position: number,
    id: string,
    resourceId: string,
    kind: string,
    dependencies: unknown[],
    status = "pending",
  ) =>
    sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,dependencies,scopes,status)
      values(${environment},1,${id},${position},${resourceId},${kind},${JSON.stringify(dependencies)}::jsonb,'[]',${status})`.execute(
      db,
    );
  await insert(envId, 0, before, resource, "updateNic", []);
  await insert(peer, 0, barrierId, barrierId, "memberBarrier", [
    {
      id: before,
      wait: "succeeded",
      crossings: [],
      seconds: 0,
      peerEnvironment: envId,
      peerResource: resource,
      peerTarget: target,
    },
  ]);
  const x = nic(2, "vm-p1");
  await insert(peer, 1, x, x.slice(5), "updateNic", [
    { id: barrierId, wait: "settle", crossings: [], seconds: 60 },
  ]);
  await sql`insert into deployed_member(environment_id,kind,resource_id,value,arm_state,confirmed_at)
    values(${envId},'nic',${nicId("vm-a1")},${JSON.stringify(target)}::jsonb,'{}',now()-interval '10 minutes')`.execute(
    db,
  );
  await sql`update arm_resource_write set status='confirmed',confirmed_at=now()-interval '10 minutes',succeeded_at=now()-interval '10 minutes'
    where environment_id=${envId} and id=${before}`.execute(db);
  expect(
    (await confirmMemberBarriers(tenantId, peer, 1, [barrierId]).execute(db))
      .rows,
  ).toHaveLength(1);

  const cookies = await session(randomUUID());
  const view = async (environment: string) => {
    const response = await app.inject({
      url: "/api/deployments/" + environment + "/1",
      cookies,
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json<DeploymentDetail>();
  };
  // The write before the barrier lists it as a waiting write; the write
  // after it waits for that write, as its edge would.
  const shown = async (own: string, after: string) => {
    const [mine, theirs] = await Promise.all([view(envId), view(peer)]);
    return {
      waiting: mine.writes.find((w) => w.id === own)?.waitingWrites,
      waits: theirs.writes
        .find((w) => w.id === after)
        ?.waits?.map((w) => [
          w.resourceId,
          w.environmentId,
          w.version,
          w.readyAt,
        ]),
    };
  };
  const held = (barrier: string, reason: string, holder: string) => ({
    waiting: [
      {
        environmentId: peer,
        version: 1,
        resourceId: barrier,
        kind: "memberBarrier",
        reason,
      },
    ],
    waits: [[holder, envId, 1, null]],
  });
  const free = { waiting: [], waits: [] };
  expect(await shown(before, x)).toEqual(free);

  await sql`insert into resource_drift(environment_id,kind,resource_id,baseline,differences,detected_at,checked_at,source)
    values(${envId},'nic',${resource},'{}','[]',now(),now(),'poll')`.execute(
    db,
  );
  expect(await shown(before, x)).toEqual(held(barrierId, "drift", resource));
  await sql`delete from resource_drift where environment_id=${envId}`.execute(
    db,
  );
  expect(await shown(before, x)).toEqual(free);

  const overwrite = "overwrite/" + randomUUID();
  await insert(envId, 1, overwrite, resource, "updateNic", [], "inflight");
  expect(await shown(before, x)).toEqual(held(barrierId, "write", resource));
  await sql`update arm_resource_write set status='confirmed',confirmed_at=now() where id=${overwrite}`.execute(
    db,
  );
  expect(await shown(before, x)).toEqual(free);

  await sql`insert into recovery_handover(environment_id,previous_instance,previous_instances,new_instance,copied_through)
    values(${envId},${randomUUID()},array[${randomUUID()}]::uuid[],${randomUUID()},1)`.execute(
    db,
  );
  expect(await shown(before, x)).toEqual(held(barrierId, "handover", resource));
  await sql`update recovery_handover set confirmed_at=now() where environment_id=${envId}`.execute(
    db,
  );
  expect(await shown(before, x)).toEqual(free);

  // An NSG before a barrier holds it until that NSG holds the target the
  // barrier waits for (issue 230).
  const nsgResource = data.managedNsgId.toLowerCase();
  const nsgWrite = "nsg:" + nsgResource;
  const nsgTarget = { kind: "nsg", rules: [] };
  const nsgBarrier = "barrier:" + "4".repeat(32);
  const y = nic(2, "vm-p2");
  await insert(
    envId,
    2,
    nsgWrite,
    data.managedNsgId,
    "updateNsg",
    [],
    "confirmed",
  );
  await insert(peer, 2, nsgBarrier, nsgBarrier, "memberBarrier", [
    {
      id: nsgWrite,
      wait: "succeeded",
      crossings: [],
      seconds: 0,
      peerEnvironment: envId,
      peerResource: nsgResource,
      peerTarget: nsgTarget,
    },
  ]);
  await insert(peer, 3, y, y.slice(5), "updateNic", [
    { id: nsgBarrier, wait: "settle", crossings: [], seconds: 60 },
  ]);
  await sql`update arm_resource_write set status='confirmed',confirmed_at=now()-interval '10 minutes',succeeded_at=now()-interval '10 minutes'
    where environment_id=${peer} and id=${nsgBarrier}`.execute(db);
  expect(await shown(nsgWrite, y)).toEqual(
    held(nsgBarrier, "target", data.managedNsgId),
  );
  await sql`insert into deployed_state(environment_id,kind,resource_id,value,confirmed_at)
    values(${envId},'nsg',${data.managedNsgId},${JSON.stringify(nsgTarget)}::jsonb,now()-interval '20 minutes')
    on conflict(environment_id,kind,resource_id) do update set value=excluded.value,confirmed_at=excluded.confirmed_at`.execute(
    db,
  );
  expect(await shown(nsgWrite, y)).toEqual(free);
}, 60000);

it("keeps a worker before migration 053 away from an Environment while a barrier is unfinished", async () => {
  const lease = (...configured: [string, string][]) =>
    db.transaction().execute(async (trx) => {
      // Every marker of a current worker but the one of migration 053.
      await sql`select set_config('nsgfw.managed_asg_planner','042',true),set_config('nsgfw.inventory_worker','037',true),set_config('nsgfw.peer_worker','1',true),
        set_config('nsgfw.recovery_worker','027',true),set_config('nsgfw.handover_worker','031',true),set_config('nsgfw.arm_write_order','020',true),
        set_config('nsgfw.arm_regional_worker','022a',true),set_config('nsgfw.member_overwrite','047',true)`.execute(
        trx,
      );
      for (const [name, value] of configured)
        await sql`select set_config(${name},${value},true)`.execute(trx);
      const { rows } =
        await sql`insert into arm_environment_lease(environment_id,owner,expires_at)
        values(${envId},${randomUUID()},now()+interval '1 minute')
        on conflict(environment_id) do update set owner=excluded.owner,expires_at=excluded.expires_at
        returning owner`.execute(trx);
      await sql`update arm_environment_lease set owner=null,expires_at=now() where environment_id=${envId}`.execute(
        trx,
      );
      return rows.length;
    });
  const { jobs } = await firstStep();
  expect(await job()).toMatchObject({ version: 2, status: "running" });
  expect(await lease()).toBe(0);
  expect(await lease(["nsgfw.member_barriers", "053"])).toBe(1);
  await deploy(jobs, 2);
  // A finished Deployment no longer fences.
  expect(await lease()).toBe(1);
  // An unfinished barrier of a membership Overwrite does.
  const overwrite = "overwrite/" + randomUUID() + "/barrier-1";
  await sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,dependencies,scopes)
    values(${envId},2,${overwrite},100,${overwrite},'memberBarrier','[]','[]')`.execute(
    db,
  );
  expect(await lease()).toBe(0);
  expect(await lease(["nsgfw.member_barriers", "053"])).toBe(1);
  await sql`update arm_resource_write set status='confirmed',confirmed_at=now(),succeeded_at=now()
    where environment_id=${envId} and id=${overwrite}`.execute(db);
  expect(await lease()).toBe(1);
}, 60000);

it("leaves a membership Overwrite in another VNet free while a barrier is unfinished", async () => {
  await firstStep();
  const held = async (vnet: string) =>
    (
      await sql<{
        held: boolean;
      }>`select member_overwrite_lock(${envId}::uuid,${vnet.toLowerCase()},null) held`.execute(
        db,
      )
    ).rows[0]?.held;
  expect((await rows(2)).find((w) => w.kind === "memberBarrier")?.status).toBe(
    "pending",
  );
  // The writes around the barrier hold their own VNet.
  expect(await held(zone.vnetId)).toBe(true);
  expect(await held(zone.vnetId.replace(/estate$/, "other"))).toBe(false);
}, 60000);

it("keeps Previews with barriers away from older Preview workers and readers", async () => {
  const fake = await estate();
  await publish(1, v1);
  await deploy(worker(fake), 1);
  const setId = randomUUID();
  await sql`insert into change_set(id,tenant_id,owner_id,base_version,revision) values(${setId},${tenantId},${actor.id},1,1)`.execute(
    db,
  );
  const barrier = {
    id: "barrier:" + "0".repeat(32),
    before: ["nic1:a"],
    after: ["nic2:a"],
    wait: "settle",
  };
  const result = (barriers: object[]) => ({
    status: "ready",
    plan: { writes: [], edges: [], barriers, steps: [] },
  });
  const insert = (revision: number, barriers: object[], capable: boolean) =>
    sql`insert into change_set_preview(set_id,revision,read_zone_operations,read_history_operations,read_import_operations,read_folder_operations,read_inventory_adopt,read_external_asgs,read_managed_asgs,read_asg_auto_adopt,read_member_writes,read_member_barriers,result,summary)
      values(${setId},${revision},true,true,true,true,true,true,true,true,true,${capable},${JSON.stringify(result(barriers))}::jsonb,'{}')`.execute(
      db,
    );
  // A 048 worker states every boundary as edges.
  await expect(insert(1, [], false)).rejects.toThrow(
    "Member-step barriers require a capable Preview worker",
  );
  await insert(1, [barrier], true);
  await insert(2, [], true);

  const role = "nsgfw_221_" + randomUUID().replaceAll("-", "");
  await sql`create role ${sql.id(role)}`.execute(db);
  try {
    await sql`grant usage on schema ${sql.id(schema)} to ${sql.id(role)}`.execute(
      db,
    );
    await sql`grant select on change_set_preview,managed_asg_hold,rule_base_value,version_fact to ${sql.id(role)}`.execute(
      db,
    );
    const visible = (reader: string) =>
      db.transaction().execute(async (trx) => {
        await sql`set local role ${sql.id(role)}`.execute(trx);
        await sql`select set_config('nsgfw.member_write_reader','048',true),set_config('nsgfw.member_barrier_reader',${reader},true)`.execute(
          trx,
        );
        return (
          await sql<{
            revision: number;
          }>`select revision from change_set_preview where set_id=${setId} order by revision`.execute(
            trx,
          )
        ).rows.map((row) => row.revision);
      });
    expect(await visible("053")).toEqual([1, 2]);
    // An older replica would read the plan without its barriers.
    expect(await visible("")).toEqual([2]);
  } finally {
    await sql`drop owned by ${sql.id(role)}`.execute(db);
    await sql`drop role ${sql.id(role)}`.execute(db);
  }
}, 60000);

it("plans the scheduler's check for another target in another Environment below the JIT threshold", async () => {
  await publish(1, v1);
  const peer = await peerEnvironment();
  const barrierId = "barrier:" + "8".repeat(32);
  const before = nic(1, "vm-a1");
  const resource = nicId("vm-a1").toLowerCase();
  await sql`insert into arm_deployment(environment_id,version) values(${peer},1)`.execute(
    db,
  );
  await sql`update arm_deployment set status=case when environment_id=${peer} then 'waiting' else 'deployed' end,
    prechecked=true,plan_version=1,settle_from=now()-interval '1 hour' where version=1 and environment_id in (${envId},${peer})`.execute(
    db,
  );
  await sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,dependencies,scopes,status,confirmed_at,succeeded_at)
    values(${envId},1,${before},0,${resource},'updateNic','[]','[]','confirmed',now(),now())`.execute(
    db,
  );
  await sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,dependencies,scopes)
    values(${peer},1,${barrierId},0,${barrierId},'memberBarrier',${JSON.stringify(
      [
        {
          id: before,
          wait: "succeeded",
          crossings: [],
          seconds: 0,
          peerEnvironment: envId,
          peerResource: resource,
          peerTarget: { nicId: nicId("vm-a1"), asgs: [] },
        },
      ],
    )}::jsonb,'[]'),
      (${peer},1,${nic(2, "vm-p1")},1,${nicId("vm-p1").toLowerCase()},'updateNic',${JSON.stringify(
        [{ id: barrierId, wait: "settle", crossings: [], seconds: 60 }],
      )}::jsonb,'[]')`.execute(db);
  // This Environment confirmed vm-a1 in y, where the peer waits for it in
  // no Managed ASG.
  await sql`insert into deployed_member(environment_id,kind,resource_id,value,arm_state,confirmed_at)
    values(${envId},'nic',${nicId("vm-a1")},${JSON.stringify({ nicId: nicId("vm-a1"), asgs: [asgId("y").toLowerCase()] })}::jsonb,'{}',now())`.execute(
    db,
  );
  // Without statistics, as in a new schema. Above jit_above_cost PostgreSQL
  // would compile the query on every tick.
  const {
    rows: [plan],
  } = await sql<{
    "QUERY PLAN": [{ Plan: { "Total Cost": number } }];
  }>`explain (format json) ${peerTargetMovedQuery(tenantId)}`.execute(db);
  const {
    rows: [jit],
  } = await sql<{
    cost: number;
  }>`select current_setting('jit_above_cost')::float8 as cost`.execute(db);
  expect(plan?.["QUERY PLAN"][0].Plan["Total Cost"]).toBeLessThan(
    jit?.cost ?? 0,
  );
  expect(
    (await peerTargetMovedQuery(tenantId).execute(db)).rows.map((e) => e.id),
  ).toEqual([peer]);
  expect((await dueArmDeployments(db, tenantId)).map((e) => e.id)).toContain(
    peer,
  );
}, 60000);
