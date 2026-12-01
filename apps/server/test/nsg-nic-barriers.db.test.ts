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
  session,
  subscriptionId,
  tenantId,
  zone,
} from "./publication-fixture.js";

// Issue 230: the NSG writes a member step holds back wait for the first-step
// writes through a barrier row, and hold back the last-step writes through
// another one. The worker confirms each once the writes before it succeeded.

type HttpClient = NonNullable<Parameters<typeof azureRead>[2]>;
const actor = { id: randomUUID(), name: "NSG barrier fixture" };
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
    description: "NSG barrier fixture",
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
 * blue bounds every join of green. Both NSGs also allow web on `port`. */
function version(
  blue: string[],
  green: string[],
  port: number,
): TranslationSnapshot {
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
              rule("web", 103, "10.0.0.0/24", port, false),
              ...n.inbound,
            ],
            outbound: [egress, ...n.outbound],
          }
        : {
            ...n,
            inbound: [
              rule("blue-pg", 101, asgId("blue"), 5432),
              rule("green-sql", 102, asgId("green"), 1433),
              rule("web", 103, "10.0.0.0/24", port, false),
              ...n.inbound,
            ],
          },
    ),
  };
}
const v1 = version(["vm-a1", "vm-a2", "vm-a3", "vm-b1"], ["vm-a4"], 8080);
const v2 = version(["vm-b1"], ["vm-a1", "vm-a2", "vm-a3", "vm-a4"], 8443);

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
      { setId, revision: 1, token: "test", description: "NSG barriers" },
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

const nsg = (z: Zone) => "nsg:" + z.managedNsgId.toLowerCase();

it("writes the NSGs a member step holds back between the leaves and the joins through barriers", async () => {
  const fake = await estate();
  const jobs = worker(fake);
  await publish(1, v1);
  await deploy(jobs, 1);
  fake.history.length = 0;
  await publish(2, v2);
  await jobs.deploy(tenantId, envId);
  const planned = await rows(2);
  const barriers = planned.filter((w) => w.kind === "memberBarrier");
  const after = (before: string[]) =>
    barriers
      .filter(
        (b) =>
          b.dependencies
            .map((d) => [d.id, d.wait])
            .sort()
            .join() ===
          before
            .map((id) => [id, "succeeded"])
            .sort()
            .join(),
      )
      .map((b) => b.id);
  const local = (id: string) =>
    planned
      .find((w) => w.id === id)
      ?.dependencies.filter((d) => d.version === undefined)
      .map((d) => [d.id, d.wait, d.seconds])
      .sort();
  const nsgs = [zone, data].map(nsg);
  // The leaves before the NSGs and, as a boundary, before the joins; the
  // NSGs before the joins.
  expect(barriers).toHaveLength(3);
  const leaves = after(moved.map((name) => nic(1, name)));
  const [toJoins] = after(nsgs);
  expect(leaves).toHaveLength(2);
  const [toNsgs] = leaves.filter((id) => local(nsgs[0] ?? "")?.[0]?.[0] === id);
  const [boundary] = leaves.filter((id) => id !== toNsgs);
  for (const id of nsgs) expect(local(id)).toEqual([[toNsgs, "settle", 1]]);
  for (const name of moved)
    expect(local(nic(2, name))).toEqual(
      [
        [boundary, "settle", 1],
        [toJoins, "settle", 1],
      ].sort(),
    );
  await deploy(jobs, 2);
  const sent = methods(fake);
  expect(sent.slice(0, 3).sort()).toEqual(
    moved.map((name) => "PUT " + nicId(name).toLowerCase()).sort(),
  );
  expect(sent.slice(3, 5).sort()).toEqual(
    [zone, data].map((z) => "PUT " + z.managedNsgId.toLowerCase()).sort(),
  );
  expect(sent.slice(5).sort()).toEqual(
    moved.map((name) => "PUT " + nicId(name).toLowerCase()).sort(),
  );
  const done = await rows(2);
  const at = (prefix: string) =>
    done
      .filter((w) => w.id.startsWith(prefix))
      .map((w) => w.succeeded?.getTime() ?? 0);
  const lastLeave = Math.max(...at("nic1:"));
  const lastNsg = Math.max(...at("nsg:"));
  for (const w of done.filter((w) => w.id.startsWith("nsg:")))
    expect((w.started?.getTime() ?? 0) - lastLeave).toBeGreaterThanOrEqual(
      1000,
    );
  for (const w of done.filter((w) => w.id.startsWith("nic2:")))
    expect((w.started?.getTime() ?? 0) - lastNsg).toBeGreaterThanOrEqual(1000);
  // Each barrier succeeded with the last of the writes before it.
  for (const barrier of done.filter((w) => w.kind === "memberBarrier"))
    expect(barrier.succeeded?.getTime()).toBe(
      Math.max(
        ...barrier.dependencies.map(
          (d) => done.find((w) => w.id === d.id)?.succeeded?.getTime() ?? 0,
        ),
      ),
    );

  const cookies = await session(randomUUID());
  const response = await app.inject({
    url: "/api/deployments/" + envId + "/2",
    cookies,
  });
  expect(response.statusCode).toBe(200);
  const view = response.json<DeploymentDetail>();
  // Barriers are listed with the writes before them, but they are no writes.
  expect(view.totalWrites).toBe(8);
  expect(view.confirmedWrites).toBe(8);
  expect(view.writes.filter((w) => w.kind === "memberBarrier")).toHaveLength(3);
}, 60000);

it("passes no later Settle floor to a superseding Version than the edges of held NSG writes did", async () => {
  const fake = await estate();
  const jobs = worker(fake);
  await publish(1, v1);
  await deploy(jobs, 1);
  await sql`update arm_resource_write set confirmed_at=confirmed_at-interval '1 hour',succeeded_at=succeeded_at-interval '1 hour'
    where environment_id=${envId} and version=1`.execute(db);
  await publish(2, v2);
  const nsgs = [zone, data].map(nsg);
  const toJoins = async () =>
    (await rows(2)).find(
      (w) =>
        w.kind === "memberBarrier" &&
        w.dependencies.every((d) => nsgs.includes(d.id)),
    );
  // The NSG writes succeeded and their barrier before the joins too.
  await expect
    .poll(
      async () => {
        await jobs.deploy(tenantId, envId);
        return (await toJoins())?.status;
      },
      { timeout: 25000, interval: 100 },
    )
    .toBe("confirmed");
  const barrier = await toJoins();
  await publish(3, v2);
  await withDeploymentLease(db, tenantId, envId, (conn, guard) =>
    prepareDeployment(conn, tenantId, envId, guard, new Date().toISOString()),
  );
  // Writes of Version 3 inherit the Settle floor of the leaves, as with
  // edges from each NSG write to each join, not one after the NSG writes.
  const inherited = (await rows(3)).flatMap((w) =>
    w.dependencies.filter((d) => d.version === 2),
  );
  expect(inherited.length).toBeGreaterThan(0);
  expect(inherited.map((d) => d.id)).not.toContain(barrier?.id);
}, 60000);
