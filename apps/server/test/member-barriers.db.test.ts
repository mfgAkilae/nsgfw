import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { sql } from "kysely";
import {
  prepareDeployment,
  sharedReadBudget,
  withDeploymentLease,
} from "@nsgfw/db";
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
  expect(methods(fake)).toEqual([
    ...moved.map((name) => "PUT " + nicId(name)),
    ...moved.map((name) => "PUT " + nicId(name)),
  ]);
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
  expect(methods(fake)).toEqual([
    "PUT " + nicId("vm-a1"),
    "PUT " + nicId("vm-a3"),
  ]);
  expect(
    (await rows(2))
      .filter((w) => w.kind === "memberBarrier" || w.id.startsWith("nic2:"))
      .map((w) => w.status),
  ).toEqual(["pending", "pending", "pending", "pending"]);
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
