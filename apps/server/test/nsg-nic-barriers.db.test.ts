import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { sql } from "kysely";
import {
  armWriteWaits,
  confirmMemberBarriers,
  heldMemberBarriers,
  prepareDeployment,
  sharedReadBudget,
  terraformPlanClosesOnly,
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
import { terraformPlanNeeded } from "../src/terraform-github.js";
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

async function publish(
  number: number,
  snapshot: TranslationSnapshot,
  settle = 1,
) {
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
        { kind: "setting", id: "settleSeconds", value: settle },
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
        crossings?: unknown[];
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
const replan = (startedAt = new Date().toISOString()) =>
  withDeploymentLease(db, tenantId, envId, (conn, guard) =>
    prepareDeployment(conn, tenantId, envId, guard, startedAt),
  );
/** Plans Version 2 and lets its joins wait a minute after the barriers
 * before them. The sweep that confirms the barrier after the NSG writes
 * checks the joins against its Settle time, and on a slow runner 1 s may
 * have passed by then. */
async function planHeldJoins() {
  await replan();
  await sql`update arm_resource_write set dependencies=(select jsonb_agg(case when d->>'id' like 'barrier:%'
      then jsonb_set(d,'{seconds}','60') else d end) from jsonb_array_elements(dependencies) d)
    where environment_id=${envId} and version=2 and id like 'nic2:%'`.execute(
    db,
  );
}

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

it("keeps a worker before migration 057 away from an Environment while a barrier after NSG writes is unfinished", async () => {
  const lease = (...configured: [string, string][]) =>
    db.transaction().execute(async (trx) => {
      // Every marker of a current worker but the one of migration 057.
      await sql`select set_config('nsgfw.managed_asg_planner','042',true),set_config('nsgfw.inventory_worker','037',true),set_config('nsgfw.peer_worker','1',true),
        set_config('nsgfw.recovery_worker','027',true),set_config('nsgfw.handover_worker','031',true),set_config('nsgfw.arm_write_order','020',true),
        set_config('nsgfw.arm_regional_worker','022a',true),set_config('nsgfw.member_overwrite','047',true),set_config('nsgfw.member_barriers','053',true)`.execute(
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
  const fake = await estate();
  const jobs = worker(fake);
  await publish(1, v1);
  await deploy(jobs, 1);
  expect(await lease()).toBe(1);
  await publish(2, v2);
  await jobs.deploy(tenantId, envId);
  expect(await job()).toMatchObject({ version: 2 });
  expect(
    (await rows(2)).some(
      (w) =>
        w.kind === "memberBarrier" &&
        w.dependencies.some((d) => d.id.startsWith("nsg:")),
    ),
  ).toBe(true);
  expect(await lease()).toBe(0);
  expect(await lease(["nsgfw.nsg_barriers", "057"])).toBe(1);
  await deploy(jobs, 2);
  // A finished Deployment no longer fences.
  expect(await lease()).toBe(1);
}, 60000);

it("passes no later Settle floor to a superseding Version than the edges of held NSG writes did", async () => {
  const fake = await estate();
  const jobs = worker(fake);
  await publish(1, v1);
  await deploy(jobs, 1);
  await sql`update arm_resource_write set confirmed_at=confirmed_at-interval '1 hour',succeeded_at=succeeded_at-interval '1 hour'
    where environment_id=${envId} and version=1`.execute(db);
  await publish(2, v2);
  await planHeldJoins();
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

it("keeps the closing-only exemption of NSG writes that a barrier holds", async () => {
  await estate();
  await publish(1, first);
  const policy = versionWriteState(first).nsgs.find(
    (n) => n.zoneId === zone.id,
  );
  if (!policy) throw Error("Missing policy");
  // The Deployed NSG still allows web; the pending write only takes it away.
  const open = {
    ...policy,
    inbound: [rule("web", 103, "10.0.0.0/24", 8080, false), ...policy.inbound],
  };
  await sql`update deployed_state set value=${JSON.stringify(open)}::jsonb
    where environment_id=${envId} and kind='nsg' and resource_id=${zone.managedNsgId}`.execute(
    db,
  );
  const insert = (id: string, position: number, kind: string, value: unknown) =>
    sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,engine_value,dependencies,scopes)
      values(${envId},1,${id},${position},${zone.managedNsgId},${kind},${JSON.stringify(value)}::jsonb,'[]','[]')`.execute(
      db,
    );
  await insert(nsg(zone), 0, "updateNsg", policy);
  const closesOnly = () => terraformPlanClosesOnly(db, tenantId, envId, 1, 1);
  expect(await closesOnly()).toBe(true);
  // A barrier row writes nothing, so it keeps the exemption.
  await insert("barrier:" + "3".repeat(32), 1, "memberBarrier", null);
  expect(await closesOnly()).toBe(true);
}, 60000);

/** Version builder with an NSG rule from the Zone into data that denies
 * `blocked`, beside the web rule on `port`. */
function crossing(
  blue: string[],
  green: string[],
  blocked: number,
  port: number,
): TranslationSnapshot {
  const snapshot = version(blue, green, port);
  return {
    ...snapshot,
    nsgs: snapshot.nsgs.map((n) =>
      n.zoneId === zone.id
        ? {
            ...n,
            outbound: [
              {
                ...rule("block-data", 99, "10.0.0.0/24", blocked, false),
                access: "deny" as const,
                destination: ["10.0.1.0/24"],
                destinationPartition: ["prefix", 4],
              },
              ...n.outbound,
            ],
          }
        : n,
    ),
  };
}

it("passes the NSG writes before a confirmed barrier on to a superseding Version while a worker restart holds the writes after it past the window", async () => {
  const fake = await estate();
  const jobs = worker(fake);
  await publish(
    1,
    crossing(["vm-a1", "vm-a2", "vm-a3", "vm-b1"], ["vm-a4"], 7100, 8080),
  );
  await deploy(jobs, 1);
  await sql`update arm_resource_write set confirmed_at=confirmed_at-interval '1 hour',succeeded_at=succeeded_at-interval '1 hour'
    where environment_id=${envId} and version=1`.execute(db);
  await publish(
    2,
    crossing(["vm-b1"], ["vm-a1", "vm-a2", "vm-a3", "vm-a4"], 7200, 8443),
  );
  await planHeldJoins();
  const nsgs = [zone, data].map(nsg);
  const toJoins = async () =>
    (await rows(2)).find(
      (w) =>
        w.kind === "memberBarrier" &&
        w.dependencies.every((d) => nsgs.includes(d.id)),
    );
  await expect
    .poll(
      async () => {
        await jobs.deploy(tenantId, envId);
        return (await toJoins())?.status;
      },
      { timeout: 25000, interval: 100 },
    )
    .toBe("confirmed");
  // Version 2's writes succeeded long ago, but a worker restart started the
  // Settle time of the joins again, past the window of recent writes.
  await sql`update arm_resource_write set confirmed_at=confirmed_at-interval '1 hour',succeeded_at=succeeded_at-interval '1 hour'
    where environment_id=${envId} and version=2 and status='confirmed'`.execute(
    db,
  );
  await sql`update arm_deployment set settle_from=now()+interval '1 hour' where environment_id=${envId} and version=2`.execute(
    db,
  );
  // Version 3 opens data on 7000, which the Zone's NSG allowed before
  // Version 2 and denies from now on. Data opens a Settle time after the
  // Zone's write of Version 2, as the edge between them would have said.
  await publish(
    3,
    crossing(["vm-b1"], ["vm-a1", "vm-a2", "vm-a3", "vm-a4"], 7000, 7000),
  );
  await withDeploymentLease(db, tenantId, envId, (conn, guard) =>
    prepareDeployment(conn, tenantId, envId, guard, new Date().toISOString()),
  );
  const inherited = (
    (await rows(3)).find((w) => w.id === nsg(data))?.dependencies ?? []
  ).filter((d) => d.version === 2 && d.id === nsg(zone));
  expect(inherited).toHaveLength(1);
  expect(inherited[0]?.crossings?.length).toBeGreaterThan(0);
}, 60000);

/** An Environment of another subscription with two Zones in a VNet of their
 * own. Their NSGs allow web from the network interfaces on a port, so the
 * member steps hold back each write that changes it. */
async function remoteEstate(fake: ReturnType<typeof deploymentFixture>) {
  const peer = randomUUID(),
    subscription = randomUUID();
  await sql`insert into environment(id,tenant_id,name,scope,deployment_mode,nsg_pattern,resource_group_pattern,inventory,checked_at,next_check_at)
    values(${peer},${tenantId},'Peer',${JSON.stringify({ kind: "subscriptions", subscriptionIds: [subscription] })}::jsonb,'ARM','test','test','verified',now(),now())`.execute(
    db,
  );
  await sql`insert into environment_member(environment_id,resource) values(${peer},${"/subscriptions/" + subscription})`.execute(
    db,
  );
  const vnet = zone.vnetId
    .replace(subscriptionId, subscription)
    .replace("estate", "remote");
  const remotes = ["a", "b"].map((name, index): Zone => ({
    ...zone,
    id: "remote-" + name,
    name: "Remote " + name,
    environmentId: peer,
    vnetId: vnet,
    subnetId: vnet + "/subnets/remote-" + name,
    managedNsgId:
      network.replace(subscriptionId, subscription) +
      "networksecuritygroups/nsg-remote-" +
      name,
    prefixes: ["10.1." + String(index) + ".0/24"],
  }));
  const spread = createTranslationSnapshot(
    { ...base, zones: [zone, data, ...remotes] },
    {
      ...snapshotInventory,
      subnets: [
        ...snapshotInventory.subnets,
        ...remotes.map((z) => ({
          id: z.subnetId,
          vnetId: vnet,
          prefixes: z.prefixes,
          region: "eastus",
        })),
      ],
      vnets: [
        ...inventory.vnets,
        { id: vnet, addressSpaces: ["10.1.0.0/16"], peerings: [] },
      ],
    },
  );
  /** The Version `local` with the remote NSGs allowing web on `port`. */
  const spanning = (
    local: TranslationSnapshot,
    port: number,
  ): TranslationSnapshot => ({
    ...local,
    base: { ...local.base, zones: spread.base.zones },
    inventory: spread.inventory,
    nsgs: [
      ...local.nsgs,
      ...spread.nsgs.flatMap((n) =>
        remotes.some((z) => z.id === n.zoneId)
          ? [
              {
                ...n,
                inbound: [
                  rule("web", 103, "10.0.0.0/24", port, false),
                  ...n.inbound,
                ],
              },
            ]
          : [],
      ),
    ],
  });
  const deployed = versionWriteState(spanning(first, 8080));
  for (const z of remotes) {
    const policy = deployed.nsgs.find((n) => n.zoneId === z.id);
    const subnet = deployed.subnets.find((s) => s.zoneId === z.id);
    if (!policy || !subnet) throw Error("Missing remote baseline");
    const baseline = {
      kind: "nsg",
      location: "eastus",
      rules: armSecurityRules(policy),
      tags: { "nsgfw-zone": z.id },
      flushConnection: false,
    };
    await sql`insert into deployed_state(environment_id,kind,resource_id,value,arm_state) values
      (${peer},'nsg',${z.managedNsgId},${JSON.stringify(policy)}::jsonb,${JSON.stringify(baseline)}::jsonb),
      (${peer},'subnet',${z.subnetId},${JSON.stringify(subnet)}::jsonb,null)`.execute(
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
  const job = async () =>
    (
      await sql<{
        status: string;
        version: number;
      }>`select status,version from arm_deployment where environment_id=${peer} order by version desc limit 1`.execute(
        db,
      )
    ).rows[0];
  const deployPeer = async (jobs: ReturnType<typeof worker>, number: number) =>
    expect
      .poll(
        async () => {
          await jobs.deploy(tenantId, peer);
          return (await job()) ?? { version: number, status: "deployed" };
        },
        { timeout: 25000, interval: 100 },
      )
      .toMatchObject({ version: number, status: "deployed" });
  const nsgWrites = async (number: number) =>
    (
      await sql<{
        id: string;
        succeeded: Date | null;
      }>`select id,succeeded_at succeeded from arm_resource_write where environment_id=${peer} and version=${number}
        and id like 'nsg:%' order by id`.execute(db)
    ).rows;
  return { peer, remotes, spanning, deploy: deployPeer, nsgWrites };
}

/** Version 1 deployed in both Environments, then Version 2 joins three
 * network interfaces to green as well and moves the remote NSGs from web on
 * 8080 to 8443, with `settle` as its Settle time. Plans the joins, writes
 * the remote NSGs and confirms the barrier from them to the joins as the
 * worker would, but without a sweep here, which sends the joins once their
 * Settle time passed. Joins alone leave the pending membership of a later
 * Commit unchanged, so its Managed ASG holds queue no new Deployment here
 * and this one plans again. */
async function remoteJoinsBarrier(settle = 1) {
  const fake = await estate();
  const remote = await remoteEstate(fake);
  const jobs = worker(fake);
  const blue = ["vm-a1", "vm-a2", "vm-a3", "vm-b1"];
  const local1 = version(blue, ["vm-a4"], 8080);
  const local2 = version(blue, ["vm-a1", "vm-a2", "vm-a3", "vm-a4"], 8080);
  await publish(1, remote.spanning(local1, 8080));
  await deploy(jobs, 1);
  await remote.deploy(jobs, 1);
  await sql`update arm_resource_write set confirmed_at=confirmed_at-interval '1 hour',succeeded_at=succeeded_at-interval '1 hour'
    where version=1`.execute(db);
  await publish(2, remote.spanning(local2, 8443), settle);
  await replan();
  await remote.deploy(jobs, 2);
  const remoteNsgs = remote.remotes.map(nsg);
  const barrier = async () =>
    (await rows(2)).find(
      (w) =>
        w.kind === "memberBarrier" &&
        w.dependencies.length > 0 &&
        w.dependencies.every((d) => remoteNsgs.includes(d.id)),
    );
  const planned = await barrier();
  if (!planned) throw Error("Missing barrier");
  expect(
    (await confirmMemberBarriers(tenantId, envId, 2, [planned.id]).execute(db))
      .rows,
  ).toHaveLength(1);
  const joins = moved.map((name) => nic(2, name));
  expect(
    (await rows(2)).filter((w) => joins.includes(w.id)).map((w) => w.status),
  ).toEqual(joins.map(() => "pending"));
  const confirmed = await barrier();
  if (confirmed?.status !== "confirmed") throw Error("Barrier not confirmed");
  return { fake, jobs, remote, local2, joins, barrier: confirmed };
}
/** Version 3 after remoteJoinsBarrier: the remote NSGs also allow ssh from
 * vm-b1, which stays in blue. The Managed ASG holds still name both NSGs,
 * so the Deployment of the joins plans again, but no member step holds
 * back these writes. */
function unheldRemoteChange(
  remote: Awaited<ReturnType<typeof remoteEstate>>,
  local: TranslationSnapshot,
): TranslationSnapshot {
  const snapshot = remote.spanning(local, 8443);
  const ssh = rule("ssh", 104, (ips["vm-b1"] ?? "") + "/32", 22, false);
  return {
    ...snapshot,
    nsgs: snapshot.nsgs.map((n) =>
      remote.remotes.some((z) => z.id === n.zoneId)
        ? { ...n, inbound: [ssh, ...n.inbound] }
        : n,
    ),
  };
}

it("keeps the local writes of a Deployment that plans again under a newer Version free of cycles", async () => {
  const fake = await estate();
  const remote = await remoteEstate(fake);
  const jobs = worker(fake);
  await publish(1, remote.spanning(v1, 8080));
  await deploy(jobs, 1);
  await remote.deploy(jobs, 1);
  // Version 2 moves the interfaces and changes the local NSGs: leaves,
  // NSG writes and joins, ordered through barriers.
  await publish(2, remote.spanning(v2, 8443));
  await planHeldJoins();
  const before = await rows(2);
  // Version 3 changes only the remote NSGs, so the Deployment of Version 2
  // plans again: it keeps its local edges and barriers and adds those of the
  // new plan.
  await publish(3, remote.spanning(v2, 9443));
  await replan();
  expect(await job()).toMatchObject({ version: 2, status: "running" });
  const after = await rows(2);
  const added = after.filter(
    (w) => w.kind === "memberBarrier" && !before.some((old) => old.id === w.id),
  );
  expect(added.length).toBeGreaterThan(0);
  const ids = new Set(after.map((w) => w.id));
  const local = after.flatMap((w) =>
    w.dependencies
      .filter(
        (d) =>
          ids.has(d.id) && !("peerEnvironment" in d) && (d.version ?? 2) === 2,
      )
      .map((d) => [d.id, w.id] as const),
  );
  // Every plan orders the first member step before the NSG and subnet
  // writes and those before the last member step, through edges and
  // barriers alike, and a created ASG before and a deleted one after its
  // users. Only edges between NSG and subnet writes keep one rank, and a
  // new plan adds none of them, so the union has no cycle.
  const kinds = new Map(after.map((w) => [w.id, w.kind]));
  const rank = (id: string): number => {
    if (kinds.get(id) === "createAsg") return 0;
    if (kinds.get(id) === "deleteAsg") return 8;
    if (id.startsWith("nic1:")) return 2;
    if (id.startsWith("nsg:") || id.startsWith("subnet:")) return 4;
    if (id.startsWith("nic2:")) return 6;
    // A barrier sits between the writes before it and those after it.
    const befores = local.filter(([, a]) => a === id).map(([b]) => rank(b));
    const afters = local.filter(([b]) => b === id).map(([, a]) => rank(a));
    const at = Math.max(0, ...befores) + 1;
    return at < Math.min(8, ...afters) ? at : Number.NaN;
  };
  expect(local.filter(([b, a]) => !(rank(b) <= rank(a)))).toEqual([]);
  const original = new Set(
    before.flatMap((w) => w.dependencies.map((d) => d.id + " " + w.id)),
  );
  expect(
    local.filter(([b, a]) => rank(b) === rank(a) && !original.has(b + " " + a)),
  ).toEqual([]);
  // And directly: no write of the Version reaches itself.
  const next = new Map<string, string[]>();
  for (const [b, a] of local) next.set(b, [...(next.get(b) ?? []), a]);
  const cyclic = [...ids].filter((start) => {
    const seen = new Set<string>();
    const stack = [...(next.get(start) ?? [])];
    while (stack.length) {
      const id = stack.pop() ?? "";
      if (id === start) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      stack.push(...(next.get(id) ?? []));
    }
    return false;
  });
  expect(cyclic).toEqual([]);
}, 90000);

it("plans another barrier before the joins when a newer Version changes the NSG writes before a confirmed one in another Environment", async () => {
  const { fake, jobs, remote, local2, joins, barrier } =
    await remoteJoinsBarrier();
  fake.history.length = 0;
  // Version 3 changes only the remote NSGs. The Deployment of the joins
  // plans again before the other Environment writes them.
  await publish(3, remote.spanning(local2, 9443));
  await replan();
  const fresh = (await armWriteWaits(db, tenantId, envId, 2, joins)).filter(
    (w) =>
      w.dependencyId?.startsWith("barrier:") &&
      w.dependencyId !== barrier.id &&
      w.readyAt === null,
  );
  expect(fresh.map((w) => w.writeId).sort()).toEqual([...joins].sort());
  await remote.deploy(jobs, 3);
  await deploy(jobs, 2);
  const lastNsg = Math.max(
    ...(await remote.nsgWrites(3)).map((w) => w.succeeded?.getTime() ?? 0),
  );
  const sent = methods(fake);
  for (const z of remote.remotes)
    expect(sent.indexOf("PUT " + z.managedNsgId.toLowerCase())).toBeLessThan(
      sent.indexOf("PUT " + nicId("vm-a1").toLowerCase()),
    );
  for (const w of (await rows(2)).filter((w) => joins.includes(w.id)))
    expect((w.started?.getTime() ?? 0) - lastNsg).toBeGreaterThanOrEqual(1000);
}, 90000);

it("holds the joins after a confirmed barrier while an NSG before it in another Environment holds the target of a newer Version, until their Deployment plans again", async () => {
  const { fake, jobs, remote, local2, joins, barrier } =
    await remoteJoinsBarrier();
  fake.history.length = 0;
  // The other Environment writes Version 3 before the Deployment of the
  // joins plans again, and their Settle time passes.
  await publish(3, remote.spanning(local2, 9443));
  await remote.deploy(jobs, 3);
  // Only Version 3's NSG writes count as recent, so the plan for it does
  // not reconstruct two writes of the same NSG.
  await sql`update arm_resource_write set confirmed_at=confirmed_at-interval '1 hour',succeeded_at=succeeded_at-interval '1 hour'
    where environment_id=${remote.peer} and version=2`.execute(db);
  await new Promise((resolve) => setTimeout(resolve, 1200));
  const held = async () =>
    (await armWriteWaits(db, tenantId, envId, 2, joins))
      .filter((w) => w.readyAt === null)
      .map((w) => [w.writeId, w.dependencyId])
      .sort();
  expect(await held()).toEqual(joins.map((id) => [id, barrier.id]).sort());
  // The first NSG before it that lacks its target holds it.
  const [first] = barrier.dependencies as {
    id: string;
    peerResource?: string;
  }[];
  expect(await heldMemberBarriers(db, tenantId, envId)).toContainEqual({
    version: 2,
    id: barrier.id,
    peerEnvironment: remote.peer,
    peerResource: first?.peerResource,
    peerWrite: first?.id,
    provenAt: expect.any(String) as string,
  });
  // The plan for Version 3 releases them.
  await replan();
  expect(await held()).toEqual([]);
  await deploy(jobs, 2);
  const lastNsg = Math.max(
    ...(await remote.nsgWrites(3)).map((w) => w.succeeded?.getTime() ?? 0),
  );
  for (const w of (await rows(2)).filter((w) => joins.includes(w.id)))
    expect((w.started?.getTime() ?? 0) - lastNsg).toBeGreaterThanOrEqual(1000);
}, 90000);

it("releases the joins after a confirmed barrier when a newer Version changes an NSG before it in another Environment without ordering it before them, although that write fails", async () => {
  const { fake, jobs, remote, local2, joins } = await remoteJoinsBarrier();
  const [changed] = remote.remotes;
  if (!changed) throw Error("Missing remote Zone");
  await publish(3, unheldRemoteChange(remote, local2));
  // As with edges, the joins wait only for what the new plan orders before
  // them.
  await replan();
  const send = fake.transport.sendRequest.bind(fake.transport);
  fake.transport.sendRequest = async (request) => {
    if (
      request.method !== "PUT" ||
      new URL(request.url).pathname.toLowerCase() !==
        changed.managedNsgId.toLowerCase()
    )
      return send(request);
    return {
      request,
      status: 403,
      headers: request.headers,
      bodyAsText: JSON.stringify({
        error: {
          code: "RequestDisallowedByPolicy",
          message: "Denied by fixture",
        },
      }),
    };
  };
  await expect
    .poll(
      async () => {
        await jobs.deploy(tenantId, remote.peer);
        return (
          await sql<{
            status: string;
          }>`select status from arm_resource_write where environment_id=${remote.peer} and version=3 and id=${nsg(changed)}`.execute(
            db,
          )
        ).rows[0]?.status;
      },
      { timeout: 25000, interval: 100 },
    )
    .toBe("failed");
  fake.history.length = 0;
  await deploy(jobs, 2);
  expect(methods(fake).sort()).toEqual(
    joins.map((id) => "PUT " + id.slice(id.indexOf(":") + 1)).sort(),
  );
}, 90000);

it("keeps the Settle time that a later confirmation of an NSG before a confirmed barrier started again when a newer Version no longer orders that NSG before the joins", async () => {
  const { remote, local2, joins } = await remoteJoinsBarrier(60);
  const [changed] = remote.remotes;
  if (!changed) throw Error("Missing remote Zone");
  // The Drift poll confirms the remote NSG again. As its edge, the barrier
  // starts the Settle time of the joins again.
  const {
    rows: [{ at } = { at: new Date(0) }],
  } = await sql<{
    at: Date;
  }>`update deployed_state set confirmed_at=now() where environment_id=${remote.peer}
    and lower(resource_id)=${changed.managedNsgId.toLowerCase()} returning confirmed_at at`.execute(
    db,
  );
  const ready = async () => {
    const waits = await armWriteWaits(db, tenantId, envId, 2, joins);
    return joins.map((id) => {
      const own = waits.filter((w) => w.writeId === id);
      return own.some((w) => w.readyAt === null)
        ? null
        : Math.max(...own.map((w) => w.readyAt?.getTime() ?? 0));
    });
  };
  expect(await ready()).toEqual(joins.map(() => at.getTime() + 60000));
  // Version 3 drops that NSG from the barrier, as it drops its edge, but
  // keeps the Settle time it started. The worker that planned the joins
  // plans them again in a later sweep, which starts no Settle time again.
  await publish(3, unheldRemoteChange(remote, local2));
  const {
    rows: [{ startedAt } = { startedAt: "" }],
  } = await sql<{
    startedAt: string;
  }>`update arm_deployment set settle_sweep_active=false where environment_id=${envId} and version=2
    returning settle_from::text "startedAt"`.execute(db);
  await replan(startedAt);
  expect(await ready()).toEqual(joins.map(() => at.getTime() + 60000));
}, 90000);

// Issue 240: a barrier of this Environment whose writes before it are network
// interfaces of the other one. A Version names it by their member values.

const peerIps: Record<string, string> = {
  "vm-p1": "10.1.0.4",
  "vm-p2": "10.1.0.5",
  "vm-p3": "10.1.0.6",
  "vm-p4": "10.1.0.7",
  "vm-p5": "10.1.0.8",
};
type Remote = Awaited<ReturnType<typeof remoteEstate>>;
function peerNetwork(remote: Remote) {
  const [home] = remote.remotes;
  if (!home) throw Error("Missing remote Zone");
  const prefix = home.managedNsgId.slice(
    0,
    home.managedNsgId.indexOf("networksecuritygroups/"),
  );
  return {
    home,
    nicId: (name: string) => prefix + "networkinterfaces/" + name,
    asgId: (name: string) =>
      prefix + "applicationsecuritygroups/asg-" + name + "-remote",
  };
}
/** Members of the Managed ASGs: blue and red hold network interfaces of the
 * other Environment, green, x and y of this one. */
interface PeerGroups {
  blue: string[];
  red: string[];
  green: string[];
  x: string[];
  y: string[];
}
/** Leaving blue only closes and joining green opens, both into data. The NSG
 * of the Zone references both ASGs, so a leave of blue in the other
 * Environment bounds every join of green here. Red reaches x on ssh, except
 * members of y. While no member of x is in y, a join of red opens and goes
 * last; once one is, it opens nothing and goes first. */
function peerSteps(remote: Remote, groups: PeerGroups): TranslationSnapshot {
  const peer = peerNetwork(remote);
  const own = (id: string, members: string[]): ManagedObject => ({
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
      addresses: [
        {
          subnetId: zone.subnetId,
          address: name === "vm-a5" ? "10.0.0.9" : (ips[name] ?? ""),
        },
      ],
    })),
  });
  const theirs = (id: string, members: string[]): ManagedObject => ({
    kind: "managedAsg",
    id,
    name: id,
    workloads: members.map((name) => ({
      kind: "nic" as const,
      id: peer.nicId(name),
      name,
      vnetId: peer.home.vnetId,
      environmentId: remote.peer,
      managedAsgId: peer.asgId(id),
      addresses: [
        { subnetId: peer.home.subnetId, address: peerIps[name] ?? "" },
      ],
    })),
  });
  const towards = (
    name: string,
    priority: number,
    destination: string,
    access: "allow" | "deny",
  ): NsgRule => ({
    ...rule(name, priority, peer.asgId("red"), 22),
    destination: [destination],
    destinationPartition: ["asg", 1],
    access,
  });
  const snapshot = remote.spanning(
    {
      ...first,
      base: {
        ...first.base,
        addresses: [
          theirs("blue", groups.blue),
          theirs("red", groups.red),
          own("green", groups.green),
          own("x", groups.x),
          own("y", groups.y),
        ],
      },
      nsgs: first.nsgs.map((n) =>
        n.zoneId === zone.id
          ? {
              ...n,
              inbound: [
                towards("red-y", 96, asgId("y"), "deny"),
                towards("red-x", 97, asgId("x"), "allow"),
                rule("blue-metrics", 101, peer.asgId("blue"), 9100),
                rule("green-metrics", 102, asgId("green"), 9101),
                ...n.inbound,
              ],
              outbound: [egress, ...n.outbound],
            }
          : {
              ...n,
              inbound: [
                rule("blue-pg", 101, peer.asgId("blue"), 5432),
                rule("green-sql", 102, asgId("green"), 1433),
                ...n.inbound,
              ],
            },
      ),
    },
    8080,
  );
  const out = rule("allow-out", 100, "10.1.0.0/16", "*", false);
  return {
    ...snapshot,
    nsgs: snapshot.nsgs.map((n) =>
      remote.remotes.some((z) => z.id === n.zoneId)
        ? { ...n, outbound: [out, ...n.outbound] }
        : n,
    ),
  };
}

/** Version 1 deployed in both Environments. Version 2 moves vm-p1 to vm-p3
 * out of blue, vm-p1 into red, vm-a4 into y and vm-a1 to vm-a3 into green.
 * This Environment plans it before vm-a4 joins y: the barrier before the
 * joins waits for the leaves of the other Environment, vm-p1 still in no
 * Managed ASG after step one. The other Environment has not planned yet. */
async function peerLeavesBarrier() {
  const fake = await estate();
  const remote = await remoteEstate(fake);
  const peer = peerNetwork(remote);
  const jobs = worker(fake);
  const nicResource = (id: string, ip: string, subnetId: string) => ({
    id,
    etag: '"nic"',
    location: "eastus",
    properties: {
      provisioningState: "Succeeded",
      ipConfigurations: [
        {
          name: "primary",
          properties: {
            privateIPAddress: ip,
            privateIPAddressVersion: "IPv4",
            subnet: { id: subnetId },
            applicationSecurityGroups: [],
          },
        },
      ],
    },
  });
  for (const [name, ip] of Object.entries(peerIps))
    fake.resources.set(
      peer.nicId(name),
      nicResource(peer.nicId(name), ip, peer.home.subnetId),
    );
  fake.resources.set(
    nicId("vm-a5"),
    nicResource(nicId("vm-a5"), "10.0.0.9", zone.subnetId),
  );
  const both = async () =>
    (
      await sql<{
        environment: string;
        status: string;
        version: number;
      }>`select distinct on (environment_id) environment_id::text environment,status,version from arm_deployment
        where environment_id in (${envId},${remote.peer}) order by environment_id,version desc`.execute(
        db,
      )
    ).rows
      .map((r) => [
        r.environment === envId ? "own" : "peer",
        r.version,
        r.status,
      ])
      .sort();
  await publish(
    1,
    peerSteps(remote, {
      blue: ["vm-p1", "vm-p2", "vm-p3", "vm-p4"],
      red: ["vm-p5"],
      green: ["vm-b1"],
      x: ["vm-a4"],
      y: ["vm-a5"],
    }),
  );
  await expect
    .poll(
      async () => {
        await jobs.deploy(tenantId, envId);
        await jobs.deploy(tenantId, remote.peer);
        return both();
      },
      { timeout: 40000, interval: 100 },
    )
    .toEqual([
      ["own", 1, "deployed"],
      ["peer", 1, "deployed"],
    ]);
  await sql`update arm_resource_write set confirmed_at=confirmed_at-interval '1 hour',succeeded_at=succeeded_at-interval '1 hour'
    where version=1`.execute(db);
  const v2 = peerSteps(remote, {
    blue: ["vm-p4"],
    red: ["vm-p1", "vm-p5"],
    green: ["vm-a1", "vm-a2", "vm-a3", "vm-b1"],
    x: ["vm-a4"],
    y: ["vm-a4", "vm-a5"],
  });
  await publish(2, v2);
  await replan();
  const leaves = ["vm-p1", "vm-p2", "vm-p3"].map(
    (name) => "nic1:" + peer.nicId(name).toLowerCase(),
  );
  const barriers = async () =>
    (await rows(2)).filter((w) => w.kind === "memberBarrier");
  const [barrier, ...others] = (await barriers()).filter((b) =>
    leaves.every((id) => b.dependencies.some((d) => d.id === id)),
  );
  if (!barrier || others.length) throw Error("Missing barrier");
  const joins = moved.map((name) => nic(2, name));
  for (const id of joins)
    expect(
      (await rows(2)).find((w) => w.id === id)?.dependencies.map((d) => d.id),
    ).toContain(barrier.id);
  return { fake, remote, jobs, peer, v2, leaves, joins, barriers, barrier };
}
/** How often the Deployment of Version 2 planned again. */
async function replans() {
  return (
    await sql<{
      count: number;
    }>`select count(*)::int count from audit_entry where "tenantId"=${tenantId} and action='armDeployment'
      and result='replanned' and subject=${"V2 · " + envId}`.execute(db)
  ).rows[0]?.count;
}

it("releases the joins after a pending barrier once the network interfaces before it in another Environment confirm the new targets of a replan", async () => {
  const { fake, remote, jobs, peer, v2, leaves, joins, barriers, barrier } =
    await peerLeavesBarrier();
  type Peer = { id: string; peerTarget?: { asgs: string[] } };
  const targets = (b?: { dependencies: Peer[] }) =>
    b?.dependencies
      .map((d) => [d.id, d.peerTarget?.asgs] as const)
      .sort(([a], [c]) => a.localeCompare(c));
  const [p1] = leaves;
  if (!p1) throw Error("Missing leave");
  const planned = await barriers();

  // A Commit before vm-a4 joins y changes no write before the barrier: the
  // replan keeps it as it is.
  await publish(3, v2);
  await replan();
  expect(await barriers()).toEqual(planned);

  // vm-a4 joins y in this Environment's first member step. From there on a
  // join of red opens nothing, so vm-p1 joins it in step one as well, and a
  // Version names the barrier before the joins anew.
  await expect
    .poll(
      async () => {
        await jobs.deploy(tenantId, envId);
        return (await rows(2)).find((w) => w.id === nic(1, "vm-a4"))?.status;
      },
      { timeout: 25000, interval: 100 },
    )
    .toBe("confirmed");
  // A barrier whose writes after it are gone, as one a replan adds for
  // writes this Deployment does not hold. It waits for vm-p1 as planned.
  const orphan = "barrier:" + "4".repeat(32);
  await sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,dependencies,due_at,scopes)
    values(${envId},2,${orphan},99,${orphan},'memberBarrier',${JSON.stringify(
      barrier.dependencies.filter((d) => d.id === p1),
    )}::jsonb,now(),${JSON.stringify(["environment:" + envId])}::jsonb)`.execute(
    db,
  );
  // The next Commit leaves the Managed ASG holds as they are, so this
  // Deployment plans again. It writes the dependencies of every pending row
  // anew, the barriers' too: the barrier the joins keep waits only for the
  // write before it here, as their edges would have, and the new barrier for
  // the new targets in the other Environment.
  await publish(4, v2);
  await replan();
  const red = [peer.asgId("red").toLowerCase()];
  const replanned = await barriers();
  const fresh = replanned.find((b) => b.id !== barrier.id && b.id !== orphan);
  expect(targets(fresh)).toEqual(
    leaves.map((id) => [id, id === p1 ? red : []]),
  );
  expect(
    replanned.find((b) => b.id === barrier.id)?.dependencies.map((d) => d.id),
  ).toEqual([nic(1, "vm-a4")]);
  expect(replanned.find((b) => b.id === orphan)?.dependencies).toEqual([]);
  for (const id of joins)
    expect(
      (await rows(2)).find((w) => w.id === id)?.dependencies.map((d) => d.id),
    ).toEqual(expect.arrayContaining([barrier.id, fresh?.id]));

  // The other Environment plans now and writes vm-p1 into red in step one.
  // The joins hold until it confirms, then wait the Settle time from there.
  const held = async () => [
    ...new Set(
      (await armWriteWaits(db, tenantId, envId, 2, joins))
        .filter((w) => w.readyAt === null)
        .map((w) => w.writeId),
    ),
  ];
  expect((await held()).sort()).toEqual([...joins].sort());
  fake.history.length = 0;
  await remote.deploy(jobs, 2);
  await deploy(jobs, 2);
  const proven = (
    await sql<{
      at: Date;
    }>`select max(confirmed_at) at from deployed_member where environment_id=${remote.peer}
      and kind='nic' and lower(resource_id)=any(${leaves.map((id) => id.slice(5))}::text[])`.execute(
      db,
    )
  ).rows[0]?.at;
  expect(
    (
      await sql<{
        asgs: string[];
      }>`select value->'asgs' asgs from deployed_member where environment_id=${remote.peer}
        and lower(resource_id)=${p1.slice(5)}`.execute(db)
    ).rows[0]?.asgs,
  ).toEqual(red);
  for (const w of (await rows(2)).filter((w) => joins.includes(w.id)))
    expect(
      (w.started?.getTime() ?? 0) - (proven?.getTime() ?? Infinity),
    ).toBeGreaterThanOrEqual(1000);
  const sent = methods(fake);
  for (const id of leaves)
    expect(sent.indexOf("PUT " + id.slice(5))).toBeLessThan(
      sent.indexOf("PUT " + nicId("vm-a1").toLowerCase()),
    );
  expect((await barriers()).map((b) => [b.id, b.status]).sort()).toEqual(
    replanned.map((b) => [b.id, "confirmed"]).sort(),
  );
}, 120000);

it("plans the joins again without a newer Commit once a network interface before a pending barrier confirms another target in the other Environment", async () => {
  const { fake, remote, jobs, peer, leaves, joins, barrier } =
    await peerLeavesBarrier();
  const [p1] = leaves;
  if (!p1) throw Error("Missing leave");
  const recorded = barrier.dependencies.find((d) => d.id === p1) as
    { peerTarget?: { asgs: string[] } } | undefined;
  expect(recorded?.peerTarget?.asgs).toEqual([]);
  // vm-a4 joins y in this Environment's first member step, and the
  // Deployment waits for the other Environment.
  await expect
    .poll(
      async () => {
        await jobs.deploy(tenantId, envId);
        return (await rows(2)).find((w) => w.id === nic(1, "vm-a4"))?.status;
      },
      { timeout: 25000, interval: 100 },
    )
    .toBe("confirmed");
  // The other Environment plans only now, from the Deployed state with vm-a4
  // in y, and writes vm-p1 into red in step one. No Commit follows.
  fake.history.length = 0;
  await remote.deploy(jobs, 2);
  const red = [peer.asgId("red").toLowerCase()];
  expect(
    (
      await sql<{
        asgs: string[];
      }>`select value->'asgs' asgs from deployed_member where environment_id=${remote.peer}
        and lower(resource_id)=${p1.slice(5)}`.execute(db)
    ).rows[0]?.asgs,
  ).toEqual(red);
  // The Deployment view tells why the barrier still waits for vm-p1.
  const response = await app.inject({
    url: "/api/deployments/" + envId + "/2",
    cookies: await session(randomUUID()),
  });
  expect(response.statusCode).toBe(200);
  expect(
    response
      .json<DeploymentDetail>()
      .writes.find((w) => w.id === barrier.id)
      ?.waits?.filter((w) => w.reason === "target")
      .map((w) => w.resourceId?.toLowerCase()),
  ).toEqual([p1.slice(5)]);
  // The scheduler finds the waiting Deployment due, and it plans again.
  expect((await jobs.due()).map((e) => e.id)).toContain(envId);
  await deploy(jobs, 2);
  const proven = (
    await sql<{
      at: Date;
    }>`select max(confirmed_at) at from deployed_member where environment_id=${remote.peer}
      and kind='nic' and lower(resource_id)=any(${leaves.map((id) => id.slice(5))}::text[])`.execute(
      db,
    )
  ).rows[0]?.at;
  for (const w of (await rows(2)).filter((w) => joins.includes(w.id)))
    expect(
      (w.started?.getTime() ?? 0) - (proven?.getTime() ?? Infinity),
    ).toBeGreaterThanOrEqual(1000);
  const sent = methods(fake);
  for (const id of leaves)
    expect(sent.indexOf("PUT " + id.slice(5))).toBeLessThan(
      sent.indexOf("PUT " + nicId("vm-a1").toLowerCase()),
    );
  expect(await replans()).toBe(1);
}, 120000);

it("keeps the joins waiting without planning again, as the edges did, while the other Environment's write of a network interface before a pending barrier failed", async () => {
  const { fake, remote, jobs, leaves, barrier } = await peerLeavesBarrier();
  const [p1] = leaves;
  if (!p1) throw Error("Missing leave");
  await expect
    .poll(
      async () => {
        await jobs.deploy(tenantId, envId);
        return (await rows(2)).find((w) => w.id === nic(1, "vm-a4"))?.status;
      },
      { timeout: 25000, interval: 100 },
    )
    .toBe("confirmed");
  const send = fake.transport.sendRequest.bind(fake.transport);
  fake.transport.sendRequest = async (request) => {
    if (
      request.method !== "PUT" ||
      new URL(request.url).pathname.toLowerCase() !== p1.slice(5)
    )
      return send(request);
    return {
      request,
      status: 403,
      headers: request.headers,
      bodyAsText: JSON.stringify({
        error: {
          code: "RequestDisallowedByPolicy",
          message: "Denied by fixture",
        },
      }),
    };
  };
  await expect
    .poll(
      async () => {
        await jobs.deploy(tenantId, remote.peer);
        return (
          await sql<{
            status: string;
          }>`select status from arm_resource_write where environment_id=${remote.peer} and version=2
            and lower(resource_id)=${p1.slice(5)}`.execute(db)
        ).rows.map((w) => w.status);
      },
      { timeout: 25000, interval: 100 },
    )
    .toContain("failed");
  for (let sweep = 0; sweep < 3; sweep++) await jobs.deploy(tenantId, envId);
  expect(await job()).toMatchObject({ version: 2, status: "waiting" });
  expect((await jobs.due()).map((e) => e.id)).not.toContain(envId);
  expect(await replans()).toBe(0);
  expect(
    (await rows(2)).find((w) => w.id === barrier.id)?.dependencies,
  ).toEqual(barrier.dependencies);
}, 120000);

/** vm-a4 joins y in this Environment's first member step, and the
 * Deployment waits for the other Environment. */
async function joinFirstStep(jobs: ReturnType<typeof worker>) {
  await expect
    .poll(
      async () => {
        await jobs.deploy(tenantId, envId);
        return (await rows(2)).find((w) => w.id === nic(1, "vm-a4"))?.status;
      },
      { timeout: 25000, interval: 100 },
    )
    .toBe("confirmed");
}
/** When the other Environment last confirmed the network interface of
 * write `id`. */
async function proof(remote: Remote, id: string) {
  const at = (
    await sql<{
      at: Date;
    }>`select confirmed_at at from deployed_member where environment_id=${remote.peer}
      and kind='nic' and lower(resource_id)=${id.slice(5)}`.execute(db)
  ).rows[0]?.at;
  if (!at) throw Error("Missing Deployed row");
  return at.getTime();
}
/** The Deployed row of the network interface of write `id` in the other
 * Environment moves to `asgs` without a write there and without a Version,
 * as a deleted Managed ASG or a deleted network interface moves it. */
async function moveDeployed(remote: Remote, id: string, asgs: string[]) {
  await sql`update deployed_member set value=jsonb_set(value,'{asgs}',${JSON.stringify(asgs)}::jsonb),confirmed_at=clock_timestamp()
    where environment_id=${remote.peer} and kind='nic' and lower(resource_id)=${id.slice(5)}`.execute(
    db,
  );
}

it("starts the Settle time of the joins no earlier than an edge would when a running Deployment plans again for a network interface that an Overwrite confirmed with another target in the other Environment", async () => {
  const { remote, jobs, leaves, joins } = await peerLeavesBarrier();
  const [p1] = leaves;
  if (!p1) throw Error("Missing leave");
  await joinFirstStep(jobs);
  await remote.deploy(jobs, 2);
  await sql`update arm_resource_write set dependencies=(select jsonb_agg(case when d->>'id' like 'barrier:%'
      then jsonb_set(d,'{seconds}','60') else d end) from jsonb_array_elements(dependencies) d)
    where environment_id=${envId} and version=2 and id like 'nic2:%'`.execute(
    db,
  );
  // An hour later a write here still waits for its Settle time, so the
  // Deployment runs. Drift on vm-p1 held its wait until an Overwrite in the
  // other Environment confirms vm-p1 in red now; no write of a network
  // interface there falls into the Settle time.
  await sql`update arm_resource_write set confirmed_at=confirmed_at-interval '1 hour',succeeded_at=succeeded_at-interval '1 hour'
    where version=2 and environment_id in (${envId},${remote.peer})`.execute(
    db,
  );
  await sql`update deployed_member set confirmed_at=confirmed_at-interval '1 hour'
    where environment_id in (${envId},${remote.peer})`.execute(db);
  await sql`update arm_deployment set status='running',settle_from=settle_from-interval '1 hour'
    where environment_id=${envId} and version=2`.execute(db);
  await sql`update deployed_member set confirmed_at=clock_timestamp() where environment_id=${remote.peer}
    and kind='nic' and lower(resource_id)=${p1.slice(5)}`.execute(db);
  const proven = await proof(remote, p1);
  // A worker that started long ago plans again, and its sweep confirms the
  // barriers whose writes before them succeeded.
  await replan(new Date(0).toISOString());
  expect(await replans()).toBe(1);
  await confirmMemberBarriers(
    tenantId,
    envId,
    2,
    (await rows(2))
      .filter((w) => w.kind === "memberBarrier" && w.status === "pending")
      .map((w) => w.id),
  ).execute(db);
  // An edge to vm-p1 would have held each join a minute from there.
  const waits = await armWriteWaits(db, tenantId, envId, 2, joins);
  for (const id of joins)
    expect(
      Math.max(
        ...waits
          .filter((w) => w.writeId === id)
          .map((w) => w.readyAt?.getTime() ?? Infinity),
      ),
    ).toBeGreaterThanOrEqual(proven + 60000);
}, 120000);

it("plans the joins again once for each confirmation in the other Environment, also when the new plan waits there for another target again", async () => {
  const { remote, jobs, peer, leaves } = await peerLeavesBarrier();
  const [p1] = leaves;
  if (!p1) throw Error("Missing leave");
  await joinFirstStep(jobs);
  await remote.deploy(jobs, 2);
  // The new plan waits for vm-p1 to leave blue again, which nothing there
  // writes before a newer Commit.
  await moveDeployed(remote, p1, [peer.asgId("blue").toLowerCase()]);
  expect((await jobs.due()).map((e) => e.id)).toContain(envId);
  for (let sweep = 0; sweep < 3; sweep++) await jobs.deploy(tenantId, envId);
  expect(await replans()).toBe(1);
  expect(await job()).toMatchObject({ version: 2, status: "waiting" });
  expect((await jobs.due()).map((e) => e.id)).not.toContain(envId);
  // A later confirmation there plans it again, once.
  await moveDeployed(remote, p1, [peer.asgId("blue").toLowerCase()]);
  for (let sweep = 0; sweep < 3; sweep++) await jobs.deploy(tenantId, envId);
  expect(await replans()).toBe(2);
}, 120000);

it("gives another target in the other Environment as the reason of a wait only for a pending write of a running or waiting Deployment", async () => {
  const { remote, jobs, leaves, barrier } = await peerLeavesBarrier();
  const [p1] = leaves;
  if (!p1) throw Error("Missing leave");
  await joinFirstStep(jobs);
  await remote.deploy(jobs, 2);
  const reasons = async () => {
    const response = await app.inject({
      url: "/api/deployments/" + envId + "/2",
      cookies: await session(randomUUID()),
    });
    expect(response.statusCode).toBe(200);
    return response
      .json<DeploymentDetail>()
      .writes.find((w) => w.id === barrier.id)
      ?.waits?.flatMap((w) => (w.reason ? [w.reason] : []));
  };
  expect(await reasons()).toEqual(["target"]);
  // A failed Deployment does not plan again for it.
  await sql`update arm_deployment set status='failed',error='Fixture' where environment_id=${envId} and version=2`.execute(
    db,
  );
  expect(await reasons()).toEqual([]);
  // Nor does a write that waits for a failed one.
  await sql`update arm_deployment set status='waiting',error=null where environment_id=${envId} and version=2`.execute(
    db,
  );
  await sql`update arm_resource_write set status='failed',error='Dependency failed.'
    where environment_id=${envId} and version=2 and id=${barrier.id}`.execute(
    db,
  );
  expect(await reasons()).toEqual([]);
}, 120000);

it("plans a running Terraform Deployment again once for each confirmation of another target in the other Environment, and only while no stage is open", async () => {
  const { remote, jobs, peer, leaves } = await peerLeavesBarrier();
  const [p1] = leaves;
  if (!p1) throw Error("Missing leave");
  await joinFirstStep(jobs);
  await sql`update arm_deployment set status='running' where environment_id=${envId} and version=2`.execute(
    db,
  );
  expect(await terraformPlanNeeded(db, envId)).toBe(false);
  await remote.deploy(jobs, 2);
  await moveDeployed(remote, p1, [peer.asgId("blue").toLowerCase()]);
  expect(await terraformPlanNeeded(db, envId)).toBe(true);
  await sql`insert into terraform_stage(environment_id,version,position,write_ids,files,status)
    values(${envId},2,0,array[]::text[],'{}'::jsonb,'open')`.execute(db);
  expect(await terraformPlanNeeded(db, envId)).toBe(false);
  await sql`delete from terraform_stage where environment_id=${envId}`.execute(
    db,
  );
  // Terraform plans with the epoch as its worker start.
  await replan(new Date(0).toISOString());
  expect(await replans()).toBe(1);
  expect(await terraformPlanNeeded(db, envId)).toBe(false);
  await moveDeployed(remote, p1, [peer.asgId("blue").toLowerCase()]);
  expect(await terraformPlanNeeded(db, envId)).toBe(true);
}, 120000);

it("plans the joins again once across worker restarts and holds them a Settle time after the other Environment confirmed", async () => {
  const { remote, jobs, leaves, joins } = await peerLeavesBarrier();
  const [p1] = leaves;
  if (!p1) throw Error("Missing leave");
  await joinFirstStep(jobs);
  await sql`update arm_deployment set status='running' where environment_id=${envId} and version=2`.execute(
    db,
  );
  await remote.deploy(jobs, 2);
  const proven = await proof(remote, p1);
  // Each new worker moves the Settle floor of a running Deployment only
  // after it checked for another target.
  await replan(new Date().toISOString());
  expect(await replans()).toBe(1);
  await replan(new Date().toISOString());
  expect(await replans()).toBe(1);
  await deploy(jobs, 2);
  for (const w of (await rows(2)).filter((w) => joins.includes(w.id)))
    expect((w.started?.getTime() ?? 0) - proven).toBeGreaterThanOrEqual(1000);
  expect(await replans()).toBe(1);
}, 120000);

it("keeps the joins waiting for a network interface the other Environment still writes after another one there confirmed another target", async () => {
  const { fake, remote, jobs, leaves, joins } = await peerLeavesBarrier();
  const [p1, p2] = leaves;
  if (!p1 || !p2) throw Error("Missing leave");
  await joinFirstStep(jobs);
  // ARM accepts the other Environment's write of vm-p2 and keeps it running.
  const send = fake.transport.sendRequest.bind(fake.transport);
  fake.transport.sendRequest = async (request) => {
    if (
      request.method !== "PUT" ||
      new URL(request.url).pathname.toLowerCase() !== p2.slice(5)
    )
      return send(request);
    fake.control.synchronous = false;
    try {
      return await send(request);
    } finally {
      fake.control.synchronous = true;
    }
  };
  const written = async () =>
    (
      await sql<{
        id: string;
        status: string;
      }>`select id,status from arm_resource_write where environment_id=${remote.peer} and version=2
        and id=any(${[p1, p2]}::text[]) order by id`.execute(db)
    ).rows.map((w) => [w.id, w.status]);
  await expect
    .poll(
      async () => {
        await jobs.deploy(tenantId, remote.peer);
        return written();
      },
      { timeout: 25000, interval: 100 },
    )
    .toEqual(
      [
        [p1, "confirmed"],
        [p2, "inflight"],
      ].sort(([a], [b]) => String(a).localeCompare(String(b))),
    );
  await jobs.deploy(tenantId, envId);
  expect(await replans()).toBe(1);
  expect(
    [
      ...new Set(
        (await armWriteWaits(db, tenantId, envId, 2, joins))
          .filter((w) => w.readyAt === null)
          .map((w) => w.writeId),
      ),
    ].sort(),
  ).toEqual([...joins].sort());
  // ARM completes vm-p2, and the joins wait a Settle time from there.
  fake.control.completed = true;
  await remote.deploy(jobs, 2);
  const proven = await proof(remote, p2);
  await deploy(jobs, 2);
  for (const w of (await rows(2)).filter((w) => joins.includes(w.id)))
    expect((w.started?.getTime() ?? 0) - proven).toBeGreaterThanOrEqual(1000);
  expect(await replans()).toBe(1);
}, 120000);
