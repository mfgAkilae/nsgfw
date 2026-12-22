import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { sql } from "kysely";
import { sharedReadBudget } from "@nsgfw/db";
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
import type { DraftPreview } from "@nsgfw/engine";
import { deploymentFixture } from "../../../packages/azure/test/deployment-fixture.js";
import { driftFixture } from "../../../packages/azure/test/drift-fixture.js";
import { fakeCredential } from "../../../packages/azure/test/inventory-fixture.js";
import {
  ruleBaseValues,
  translationValues,
} from "../../../packages/db/src/version-values.js";
import { publishVersion } from "../../../packages/db/src/versions.js";
import { publicationLock } from "../../../packages/db/src/deployment-plan.js";
import { requestOverwrite } from "../../../packages/db/src/drift-overwrite.js";
import { armDeploymentJobs } from "../src/arm-deployment.js";
import { migrate, openDatabase } from "@nsgfw/db";
import {
  address,
  app,
  base,
  db,
  edit,
  envId,
  inventory,
  options,
  origin,
  post,
  previous039cModule,
  session,
  subscriptionId,
  tenantId,
  zone,
} from "./publication-fixture.js";

type HttpClient = NonNullable<Parameters<typeof azureRead>[2]>;
const actor = { id: randomUUID(), name: "Member step fixture" };
const network =
  "/subscriptions/" +
  subscriptionId +
  "/resourcegroups/test/providers/microsoft.network/";
const nicId = (name: string) => network + "networkinterfaces/" + name;
const asgId = (name: string) =>
  network + "applicationsecuritygroups/asg-" + name + "-estate";
const data: Zone = {
  ...zone,
  id: "data",
  name: "Data",
  subnetId: zone.vnetId + "/subnets/data",
  managedNsgId: network + "networksecuritygroups/nsg-data",
  prefixes: ["10.0.1.0/24"],
};
const ips: Record<string, string> = {
  "vm-web1": "10.0.0.4",
  "vm-web2": "10.0.0.5",
  "vm-app1": "10.0.0.6",
};
const ipv6 = {
  name: "v6",
  properties: {
    privateIPAddress: "2001:db8::4",
    privateIPAddressVersion: "IPv6",
    subnet: { id: zone.subnetId },
    applicationSecurityGroups: [],
  },
};
const external = network + "applicationsecuritygroups/asg-team-owned";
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
    description: "member step fixture",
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
// The Zone of the network interfaces lets them out, so their membership
// decides at the inbound side of data.
const egress = rule("allow-out", 100, "10.0.0.0/24", "*", false);
function policies(inbound: NsgRule[]) {
  return first.nsgs.map((n) =>
    n.zoneId === zone.id
      ? { ...n, outbound: [egress, ...n.outbound] }
      : { ...n, inbound: [...inbound, ...n.inbound] },
  );
}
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
      addresses: [
        { subnetId: zone.subnetId, address: ips[name] ?? "" },
        ...(name === "vm-web1"
          ? [{ subnetId: zone.subnetId, address: "2001:db8::4" }]
          : []),
      ],
    })),
  };
}
function version(
  addresses: ManagedObject[],
  inbound: NsgRule[],
): TranslationSnapshot {
  return {
    ...first,
    base: { ...first.base, addresses },
    nsgs: policies(inbound),
  };
}

interface Publisher {
  publishVersion: typeof publishVersion;
  ruleBaseValues: typeof ruleBaseValues;
  translationValues: typeof translationValues;
}
async function publish(
  number: number,
  snapshot: TranslationSnapshot,
  publisher: Publisher = { publishVersion, ruleBaseValues, translationValues },
  connection: ReturnType<typeof openDatabase> = db,
) {
  const setId = randomUUID();
  await connection.transaction().execute(async (trx) => {
    await publicationLock.execute(trx);
    await sql`insert into user_preferences(tenant_id,object_id) values(${tenantId},${actor.id}) on conflict do nothing`.execute(
      trx,
    );
    await sql`insert into change_set(id,tenant_id,owner_id,base_version,revision) values(${setId},${tenantId},${actor.id},${number - 1},1)`.execute(
      trx,
    );
    await publisher.publishVersion(
      trx,
      number,
      actor,
      { setId, revision: 1, token: "test", description: "Member steps" },
      publisher.ruleBaseValues(snapshot.base),
      [
        ...publisher.translationValues(snapshot),
        { kind: "setting", id: "settleSeconds", value: 1 },
      ],
      "0".repeat(64),
      snapshot,
      () => {},
    );
  });
}

/** A fake ARM estate whose NSGs, subnets and network interfaces match the Deployed state. */
async function estate() {
  const fake = deploymentFixture(zone.subnetId);
  fake.control.visible = true;
  fake.control.synchronous = true;
  const deployed = versionWriteState({
    ...first,
    nsgs: policies([]),
  });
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
              applicationSecurityGroups:
                name === "vm-web1" ? [{ id: external }] : [],
            },
          },
          ...(name === "vm-web1" ? [ipv6] : []),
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
async function deploy(
  jobs: ReturnType<typeof worker>,
  number: number,
  status = "deployed",
) {
  await expect
    .poll(
      async () => {
        await jobs.deploy(tenantId, envId);
        return job();
      },
      { timeout: 25000, interval: 100 },
    )
    .toMatchObject({ version: number, status });
}
async function detail(number: number) {
  const cookies = await session(randomUUID());
  const response = await app.inject({
    url: "/api/deployments/" + envId + "/" + String(number),
    cookies,
  });
  expect(response.statusCode).toBe(200);
  return response.json<DeploymentDetail>();
}
async function timing(number: number) {
  const { rows } = await sql<{
    id: string;
    started: Date;
    succeeded: Date;
  }>`select id,retry_started_at started,succeeded_at succeeded from arm_resource_write
    where environment_id=${envId} and version=${number}`.execute(db);
  return new Map(rows.map((r) => [r.id, r]));
}
const methods = (fake: ReturnType<typeof deploymentFixture>) =>
  fake.history
    .filter((h) => h.method !== "GET")
    .map((h) => h.method + " " + h.id.toLowerCase());
const id = (kind: string, resource: string) =>
  kind + ":" + resource.toLowerCase();

const v1 = version(
  [object("admins", ["vm-web1"]), object("batch", ["vm-web2"])],
  [
    rule("rdp", 101, asgId("admins"), 3389),
    rule("sql", 102, asgId("batch"), 1433),
  ],
);
const v2 = version(
  [object("batch", ["vm-web2", "vm-app1"])],
  [
    rule("sql", 102, asgId("batch"), 1433),
    rule("https", 103, "10.0.0.0/24", 443, false),
  ],
);

it("creates Managed ASGs empty, leaves first, writes NSGs between the member steps, joins last and deletes the emptied ASG", async () => {
  const fake = await estate();
  const jobs = worker(fake);
  await publish(1, v1);
  await deploy(jobs, 1);
  // Under the Deployed NSG contents both joins change no flow, so they are
  // the first step. The NSG write that opens rdp and mssql comes after them.
  expect(methods(fake)).toEqual([
    "PUT " + asgId("admins"),
    "PUT " + asgId("batch"),
    "PUT " + nicId("vm-web1"),
    "PUT " + nicId("vm-web2"),
    "PUT " + data.managedNsgId.toLowerCase(),
  ]);
  const created = fake.resources.get(asgId("admins"));
  expect(created?.properties).toEqual({ provisioningState: "Succeeded" });
  expect(typeof created?.tags?.["nsgfw-managed-by"]).toBe("string");

  fake.history.length = 0;
  await publish(2, v2);
  await deploy(jobs, 2);
  // The emptied ASG goes once its last member has left and no NSG rule
  // references it. The join still waits for the Settle time.
  expect(methods(fake)).toEqual([
    "PUT " + nicId("vm-web1"),
    "PUT " + data.managedNsgId.toLowerCase(),
    "DELETE " + asgId("admins"),
    "PUT " + nicId("vm-app1"),
  ]);
  const view = await detail(2);
  expect(view.status).toBe("deployed");
  expect(
    view.writes.map((w) => ({
      id: w.id,
      kind: w.kind,
      status: w.status,
      // Version 1's membership writes add a Settle time barrier of their own.
      dependencies: w.dependencies
        .filter((d) => d.version === undefined)
        .map((d) => [d.id, d.seconds]),
    })),
  ).toEqual([
    {
      id: id("nic1", nicId("vm-web1")),
      kind: "updateNic",
      status: "confirmed",
      dependencies: [],
    },
    {
      id: id("nsg", data.managedNsgId),
      kind: "updateNsg",
      status: "confirmed",
      dependencies: [[id("nic1", nicId("vm-web1")), 1]],
    },
    {
      id: id("nic2", nicId("vm-app1")),
      kind: "updateNic",
      status: "confirmed",
      dependencies: [[id("nsg", data.managedNsgId), 1]],
    },
    {
      id: id("asg", asgId("admins")),
      kind: "deleteAsg",
      status: "confirmed",
      dependencies: [
        [id("nic1", nicId("vm-web1")), 0],
        [id("nsg", data.managedNsgId), 0],
      ],
    },
  ]);
  // A write behind a member-step boundary starts a Settle time after the
  // write before it reported Succeeded.
  const times = await timing(2);
  const leave = times.get(id("nic1", nicId("vm-web1")));
  const nsg = times.get(id("nsg", data.managedNsgId));
  const join = times.get(id("nic2", nicId("vm-app1")));
  if (!leave || !nsg || !join) throw Error("Missing write timing");
  expect(
    nsg.started.getTime() - leave.succeeded.getTime(),
  ).toBeGreaterThanOrEqual(1000);
  expect(
    join.started.getTime() - nsg.succeeded.getTime(),
  ).toBeGreaterThanOrEqual(1000);
  // The leave wrote the IPv4 IP configuration only and kept the team's ASG.
  const web1 = fake.resources.get(nicId("vm-web1"));
  expect(web1?.properties.ipConfigurations).toEqual([
    {
      name: "primary",
      properties: {
        privateIPAddress: "10.0.0.4",
        privateIPAddressVersion: "IPv4",
        subnet: { id: zone.subnetId },
        applicationSecurityGroups: [{ id: external }],
      },
    },
    ipv6,
  ]);
  expect(
    (
      await sql`select kind,lower(resource_id) id,value->'asgs' asgs from deployed_member order by kind,resource_id`.execute(
        db,
      )
    ).rows,
  ).toEqual([
    { kind: "asg", id: asgId("batch"), asgs: null },
    { kind: "nic", id: nicId("vm-app1"), asgs: [asgId("batch")] },
    // The row of the leave remains for waits in other Environments.
    { kind: "nic", id: nicId("vm-web1"), asgs: [] },
    { kind: "nic", id: nicId("vm-web2"), asgs: [asgId("batch")] },
  ]);
}, 60000);

it("moves a network interface between ASG objects in at most two writes", async () => {
  const fake = await estate();
  const jobs = worker(fake);
  await publish(1, v1);
  await deploy(jobs, 1);
  fake.history.length = 0;
  // Leaving batch only closes mssql, joining admins opens rdp.
  await publish(
    2,
    version(
      [object("admins", ["vm-web1", "vm-web2"])],
      [rule("rdp", 101, asgId("admins"), 3389)],
    ),
  );
  await deploy(jobs, 2);
  expect(methods(fake)).toEqual([
    "PUT " + nicId("vm-web2"),
    "PUT " + data.managedNsgId.toLowerCase(),
    "DELETE " + asgId("batch"),
    "PUT " + nicId("vm-web2"),
  ]);
  const view = await detail(2);
  expect(
    view.writes
      .filter((w) => w.resourceId.toLowerCase() === nicId("vm-web2"))
      .map((w) => w.id),
  ).toEqual([id("nic1", nicId("vm-web2")), id("nic2", nicId("vm-web2"))]);
}, 60000);

it("fails membership writes without the nsgfw ASG Writer role and keeps the dependent NSG write unsent", async () => {
  const fake = await estate();
  const granted = driftFixture(zone.subnetId).transport;
  const denied: HttpClient = {
    async sendRequest(request) {
      const response = await granted.sendRequest(request);
      if (!new URL(request.url).pathname.endsWith("/permissions"))
        return response;
      return {
        ...response,
        bodyAsText: JSON.stringify({
          value: [
            {
              actions: ["*"],
              notActions: ["Microsoft.Network/networkInterfaces/write"],
            },
          ],
        }),
      };
    },
  };
  await publish(1, v1);
  await deploy(worker(fake, denied), 1, "failed");
  expect(await job()).toMatchObject({
    error: "ASG Writer permissions unavailable.",
  });
  expect(methods(fake)).toEqual([]);
  const view = await detail(1);
  expect(view.writes.map((w) => [w.kind, w.status, w.error])).toEqual([
    ["createAsg", "failed", "ASG Writer permissions unavailable."],
    ["createAsg", "failed", "ASG Writer permissions unavailable."],
    ["updateNic", "failed", "ASG Writer permissions unavailable."],
    ["updateNic", "failed", "ASG Writer permissions unavailable."],
    ["updateNsg", "pending", null],
  ]);
}, 60000);

it("resumes a membership write after a lost response and an expired lease without sending it twice", async () => {
  const fake = await estate();
  await publish(1, v1);
  fake.control.loseResponse = true;
  const crashed = worker(fake);
  await expect
    .poll(
      async () => {
        await crashed.deploy(tenantId, envId);
        return (
          await sql<{
            status: string;
          }>`select status from arm_resource_write where id=${id("asg", asgId("admins"))}`.execute(
            db,
          )
        ).rows[0]?.status;
      },
      { timeout: 10000, interval: 100 },
    )
    .toBe("inflight");
  // The worker dies. Its lease expires and a new worker takes over.
  await sql`update arm_environment_lease set expires_at=clock_timestamp() where environment_id=${envId}`.execute(
    db,
  );
  const takeover = worker(fake);
  await deploy(takeover, 1);
  expect(
    methods(fake).filter((m) => m === "PUT " + asgId("admins")),
  ).toHaveLength(1);
  expect(
    (
      await sql`select kind,lower(resource_id) id from deployed_member order by kind,resource_id`.execute(
        db,
      )
    ).rows,
  ).toEqual([
    { kind: "asg", id: asgId("admins") },
    { kind: "asg", id: asgId("batch") },
    { kind: "nic", id: nicId("vm-web1") },
    { kind: "nic", id: nicId("vm-web2") },
  ]);
}, 60000);

it("plans member steps for a Deployment that a worker without them held", async () => {
  const fake = await estate();
  await publish(1, v1);
  const nsg = data.managedNsgId.toLowerCase();
  // A 039c worker materialized the plan and failed the held NSG write.
  await sql`update arm_deployment set status='failed',error='Managed ASG member steps required.',write_order_recorded=true,plan_version=1
    where environment_id=${envId} and version=1`.execute(db);
  await sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,target,engine_value,dependencies,scopes,status,error)
    values(${envId},1,${"nsg:" + nsg},0,${data.managedNsgId},'updateNsg','{}'::jsonb,'{}'::jsonb,'[]'::jsonb,'[]'::jsonb,'failed','Managed ASG member steps required.')`.execute(
    db,
  );
  await deploy(worker(fake), 1);
  expect(methods(fake)).toEqual([
    "PUT " + asgId("admins"),
    "PUT " + asgId("batch"),
    "PUT " + nicId("vm-web1"),
    "PUT " + nicId("vm-web2"),
    "PUT " + nsg,
  ]);
}, 60000);

it("confirms a wait in another Environment for a network interface that leaves every Managed ASG", async () => {
  const fake = await estate();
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
  const remote: Zone = {
    ...zone,
    id: "remote",
    name: "Remote",
    environmentId: peer,
    vnetId: vnet,
    subnetId: vnet + "/subnets/remote",
    managedNsgId:
      network.replace(subscriptionId, subscription) +
      "networksecuritygroups/nsg-remote",
    prefixes: ["10.1.0.0/24"],
  };
  const spread = createTranslationSnapshot(
    { ...base, zones: [zone, data, remote] },
    {
      ...snapshotInventory,
      subnets: [
        ...snapshotInventory.subnets,
        {
          id: remote.subnetId,
          vnetId: vnet,
          prefixes: remote.prefixes,
          region: "eastus",
        },
      ],
      vnets: [
        ...inventory.vnets,
        { id: vnet, addressSpaces: ["10.1.0.0/16"], peerings: [] },
      ],
    },
  );
  // vm-web1 reaches the remote Zone on ssh until it leaves admins.
  const ssh = rule("ssh-web1", 110, ips["vm-web1"] ?? "", 22, false);
  const spanning = (
    snapshot: TranslationSnapshot,
    inbound: NsgRule[],
  ): TranslationSnapshot => ({
    ...snapshot,
    base: { ...snapshot.base, zones: spread.base.zones },
    inventory: spread.inventory,
    nsgs: [
      ...snapshot.nsgs,
      ...spread.nsgs.flatMap((n) =>
        n.zoneId === remote.id
          ? [{ ...n, inbound: [...inbound, ...n.inbound] }]
          : [],
      ),
    ],
  });
  const before = versionWriteState(spanning(version([], []), [ssh]));
  const policy = before.nsgs.find((n) => n.zoneId === remote.id);
  const association = before.subnets.find((s) => s.zoneId === remote.id);
  if (!policy || !association) throw Error("Missing remote baseline");
  const baseline = {
    kind: "nsg",
    location: "eastus",
    rules: armSecurityRules(policy),
    tags: { "nsgfw-zone": remote.id },
    flushConnection: false,
  };
  await sql`insert into deployed_state(environment_id,kind,resource_id,value,arm_state) values
    (${peer},'nsg',${remote.managedNsgId},${JSON.stringify(policy)}::jsonb,${JSON.stringify(baseline)}::jsonb),
    (${peer},'subnet',${remote.subnetId},${JSON.stringify(association)}::jsonb,null)`.execute(
    db,
  );
  fake.resources.set(remote.subnetId, {
    id: remote.subnetId,
    etag: '"subnet"',
    properties: {
      addressPrefix: remote.prefixes[0],
      networkSecurityGroup: { id: remote.managedNsgId },
      provisioningState: "Succeeded",
    },
  });
  fake.resources.set(remote.managedNsgId, {
    id: remote.managedNsgId,
    etag: '"before"',
    location: "eastus",
    tags: baseline.tags,
    properties: {
      securityRules: baseline.rules,
      provisioningState: "Succeeded",
      flushConnection: false,
    },
  });
  const peerJob = async () =>
    (
      await sql<{
        status: string;
        version: number;
      }>`select status,version from arm_deployment where environment_id=${peer} order by version desc limit 1`.execute(
        db,
      )
    ).rows[0];
  const jobs = worker(fake);
  await publish(1, spanning(v1, [ssh]));
  await deploy(jobs, 1);
  await expect
    .poll(
      async () => {
        await jobs.deploy(tenantId, peer);
        return (await peerJob())?.status ?? "deployed";
      },
      { timeout: 25000, interval: 100 },
    )
    .toBe("deployed");
  fake.history.length = 0;
  await publish(
    2,
    spanning(
      version(
        [object("batch", ["vm-web2"])],
        [rule("sql", 102, asgId("batch"), 1433)],
      ),
      [],
    ),
  );
  // The remote NSG plans before vm-web1 leaves its only Managed ASG and
  // waits for that write in the other Environment.
  await jobs.deploy(tenantId, peer);
  expect(await peerJob()).toMatchObject({ version: 2, status: "waiting" });
  await deploy(jobs, 2);
  await expect
    .poll(
      async () => {
        await jobs.deploy(tenantId, peer);
        return peerJob();
      },
      { timeout: 25000, interval: 100 },
    )
    .toMatchObject({ version: 2, status: "deployed" });
  const sent = methods(fake);
  expect(sent.indexOf("PUT " + nicId("vm-web1"))).toBeGreaterThanOrEqual(0);
  expect(sent.indexOf("PUT " + nicId("vm-web1"))).toBeLessThan(
    sent.indexOf("PUT " + remote.managedNsgId.toLowerCase()),
  );
}, 90000);

it("overwrites a drifted NSG in an ARM Environment whose Managed ASG objects have members", async () => {
  const fake = await estate();
  const jobs = worker(fake);
  await publish(1, v1);
  await deploy(jobs, 1);
  const nsg = data.managedNsgId.toLowerCase();
  const {
    rows: [deployed],
  } = await sql<{
    baseline: unknown;
  }>`select arm_state baseline from deployed_state where environment_id=${envId} and lower(resource_id)=${nsg}`.execute(
    db,
  );
  await sql`insert into drift_check(environment_id,attempted_at,unavailable) values(${envId},now(),false) on conflict do nothing`.execute(
    db,
  );
  await sql`update environment set automatic_overwrite=true where id=${envId}`.execute(
    db,
  );
  // Someone removed the Version tag of the NSG in Azure.
  const live = fake.resources.get(data.managedNsgId);
  const tag = live?.tags?.["nsgfw-version"];
  if (!live?.tags || tag === undefined) throw Error("Missing deployed NSG");
  delete live.tags["nsgfw-version"];
  const checkedAt = new Date().toISOString();
  await sql`insert into resource_drift(environment_id,resource_id,kind,baseline,differences,source,detected_at,checked_at)
    values(${envId},${nsg},'nsg',${JSON.stringify(deployed?.baseline)}::jsonb,
      ${JSON.stringify([{ field: "tags/nsgfw-version", azure: "null", deployed: JSON.stringify(tag) }])}::jsonb,'poll',now(),${checkedAt})`.execute(
    db,
  );
  // The Managed ASG hold is a fence for 039c workers only.
  expect(
    await requestOverwrite(db, tenantId, null, {
      environmentId: envId,
      resourceId: nsg,
      checkedAt,
    }),
  ).toBe(202);
  fake.history.length = 0;
  await expect
    .poll(
      async () => {
        await jobs.deploy(tenantId, envId);
        return (
          await sql`select status from arm_resource_write where id like 'overwrite/%'`.execute(
            db,
          )
        ).rows;
      },
      { timeout: 25000, interval: 100 },
    )
    .toEqual([{ status: "confirmed" }]);
  expect(methods(fake)).toEqual(["PUT " + nsg]);
  expect(fake.resources.get(data.managedNsgId)?.tags?.["nsgfw-version"]).toBe(
    tag,
  );
}, 60000);

/** Leaving x opens ssh under the Deployed NSG of data, so the leave goes
 * last. Until it lands, the target NSG lets vm-web1 reach data on port 80. */
async function memberStepConflict() {
  const denySsh: NsgRule = {
    ...rule("deny-ssh", 100, asgId("x"), 22),
    access: "deny",
  };
  const held = versionWriteState({
    ...first,
    nsgs: policies([denySsh, rule("web", 200, "10.0.0.0/24", "*", false)]),
  }).nsgs.find((n) => n.zoneId === data.id);
  await sql`update deployed_state set value=${JSON.stringify(held)}::jsonb
    where environment_id=${envId} and kind='nsg' and lower(resource_id)=${data.managedNsgId.toLowerCase()}`.execute(
    db,
  );
  const asg = {
    id: asgId("x"),
    environmentId: envId,
    vnetId: zone.vnetId.toLowerCase(),
    location: "eastus",
  };
  const members = ["vm-web1", "vm-web2"].map((name) => ({
    nicId: nicId(name),
    environmentId: envId,
    vnetId: zone.vnetId.toLowerCase(),
    ips: [ips[name]],
    asgs: [asg.id],
    region: "eastus",
  }));
  for (const [kind, resource, value, state] of [
    ["asg", asg.id, asg, { kind: "asg", location: "eastus", tags: {} }],
    ...members.map(
      (m) =>
        [
          "nic",
          m.nicId,
          m,
          { kind: "nic", asgs: [asg.id], managed: [asg.id] },
        ] as const,
    ),
  ] as const)
    await sql`insert into deployed_member(environment_id,kind,resource_id,value,arm_state,confirmed_at)
      values(${envId},${kind},${resource},${JSON.stringify(value)}::jsonb,${JSON.stringify(state)}::jsonb,clock_timestamp())`.execute(
      db,
    );
  return version(
    [object("x", ["vm-web2"])],
    [rule("http", 100, asgId("x"), 80)],
  );
}

it("names the flows of a member step that fails at Deployment time in the scope-filtered Deployment view", async () => {
  const fake = await estate();
  await publish(1, await memberStepConflict());
  await deploy(worker(fake), 1, "failed");
  expect(await job()).toMatchObject({ error: "Not orderable." });
  expect(methods(fake)).toEqual([]);
  const view = await detail(1);
  expect(view.error).toBe("Not orderable.");
  expect(view.memberSteps).toMatchObject({
    limit: false,
    flows: [
      {
        step: 2,
        nics: [
          {
            id: nicId("vm-web1"),
            environmentId: envId,
            vnetId: zone.vnetId.toLowerCase(),
          },
        ],
        atoms: [],
        witness: { source: "10.0.0.4", destinationPort: 80 },
      },
    ],
  });
  // A Zone Viewer without the network interface's VNet sees no flow.
  const group = randomUUID();
  await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by)
    values(${tenantId},${"zone:" + data.id},'group',${group},'viewer','test')`.execute(
    db,
  );
  const scoped = await app.inject({
    url: "/api/deployments/" + envId + "/1",
    cookies: await session(randomUUID(), false, [group]),
  });
  expect(scoped.statusCode).toBe(200);
  expect(scoped.json<DeploymentDetail>().memberSteps).toEqual({
    limit: false,
    flows: [],
  });
  expect(scoped.body).not.toContain(nicId("vm-web1"));
}, 60000);

it("blocks a Change set in Preview, Submit and Commit when a member step opens a flow in some combination", async () => {
  await estate();
  await publish(1, await memberStepConflict());
  const ownerId = randomUUID();
  const owner = await session(ownerId);
  const draft = await edit(
    owner,
    "noop",
    "Unrelated rule",
    "create",
    { enabled: false },
    false,
  );
  const preview = async () =>
    (
      await app.inject({
        cookies: owner,
        url:
          "/api/change-sets/" +
          draft.setId +
          "/previews/" +
          String(draft.revision),
      })
    ).json<{ artifact: DraftPreview | null }>().artifact;
  await expect
    .poll(async () => (await preview())?.status, { timeout: 15000 })
    .toBe("blocked");
  const artifact = await preview();
  if (artifact?.status !== "blocked" || artifact.reason !== "memberSteps")
    throw new Error(
      "Expected a member-step failure: " + JSON.stringify(artifact),
    );
  expect(artifact.limit).toBe(false);
  expect(artifact.flows).toMatchObject([
    {
      step: 2,
      nics: [
        {
          id: nicId("vm-web1"),
          environmentId: envId,
          vnetId: zone.vnetId.toLowerCase(),
        },
      ],
      // The flow opens while the leave has not landed yet.
      atoms: [],
      witness: { source: "10.0.0.4", destinationPort: 80 },
    },
  ]);
  const summary = (
    await app.inject({
      url: "/api/change-sets/current/preview",
      cookies: owner,
    })
  ).json<{ summary: { status: string; reason: string } }>().summary;
  expect(summary).toMatchObject({ status: "blocked", reason: "memberSteps" });

  const submitted = await app.inject({
    url: "/api/change-sets/" + draft.setId + "/decision",
    method: "POST",
    cookies: owner,
    headers: { origin },
    payload: { decision: "submit", revision: draft.revision },
  });
  expect(submitted.statusCode).toBe(409);
  const committed = await post(app, owner, draft);
  expect(committed.statusCode).toBe(409);
  expect(committed.json()).toEqual({
    reason: "memberSteps",
    limit: false,
    flows: artifact.flows,
  });
  // A Zone editor without the network interface's VNet sees no flow.
  const group = randomUUID();
  await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by)
    values(${tenantId},${"zone:" + data.id},'group',${group},'editor','test')`.execute(
    db,
  );
  await sql`update auth_session set instance_admin=false,group_ids=array[${group}],group_checked_at=clock_timestamp()
    where tenant_id=${tenantId} and object_id=${ownerId}`.execute(db);
  const limited = await post(app, owner, draft);
  expect(limited.statusCode).toBe(409);
  expect(limited.json()).toEqual({
    reason: "memberSteps",
    limit: false,
    flows: [],
  });
  expect(
    (await sql`select number from version_commit where number>1`.execute(db))
      .rows,
  ).toEqual([]);
}, 60000);

it.runIf(!!process.env.NSGFW_039C_ROOT)(
  "keeps a compiled 039c worker from writing membership and continues its held plan with member steps after the upgrade",
  { meta: { from039c: true }, timeout: 90000 },
  async () => {
    const oldDb = (await import(
      previous039cModule("packages/db/dist/index.js")
    )) as typeof import("@nsgfw/db");
    const oldVersions = (await import(
      previous039cModule("packages/db/dist/versions.js")
    )) as typeof import("../../../packages/db/src/versions.js");
    const oldValues = (await import(
      previous039cModule("packages/db/dist/version-values.js")
    )) as typeof import("../../../packages/db/src/version-values.js");
    const oldAzure = (await import(
      previous039cModule("packages/azure/dist/index.js")
    )) as typeof import("@nsgfw/azure");
    const oldServer = (await import(
      previous039cModule("apps/server/dist/arm-deployment.js")
    )) as typeof import("../src/arm-deployment.js");
    const legacy = oldDb.openDatabase(address.href);
    try {
      const ledger = async () =>
        (
          await sql<{
            name: string;
          }>`select name from kysely_migration order by name`.execute(db)
        ).rows.map((r) => r.name);
      expect((await ledger()).at(-1)).toBe("039c-managed-asg");
      const fake = await estate();
      await publish(
        1,
        v1,
        {
          publishVersion: oldVersions.publishVersion,
          ruleBaseValues: oldValues.ruleBaseValues,
          translationValues: oldValues.translationValues,
        },
        legacy,
      );
      const budget = oldDb.sharedReadBudget(legacy);
      const old = oldServer.armDeploymentJobs(
        legacy,
        tenantId,
        oldAzure.azureEnvironmentAccess(
          tenantId,
          oldAzure.azureRead(
            fakeCredential,
            budget,
            driftFixture(zone.subnetId).transport,
          ),
        ),
        oldAzure.deploymentArm(fakeCredential, budget, fake.transport),
        options.commitPrecheck,
      );
      // 039c holds the NSG write that depends on the memberships.
      await deploy(old, 1, "failed");
      expect(await job()).toMatchObject({
        error: "Managed ASG member steps required.",
      });
      expect(methods(fake)).toEqual([]);

      await migrate(db);
      expect((await ledger()).slice(-21)).toEqual([
        "040-terraform-github",
        "040b-terraform-settings",
        "040c-terraform-bootstrap",
        "040d-terraform-publication-grants",
        "041-alert-notifications",
        "042-asg-member-steps",
        "043-precheck-waivers",
        "044-terraform-drift",
        "045-terraform-azure-devops",
        "046-asg-auto-adopt",
        "047-asg-membership-drift",
        "048-preview-member-writes",
        "049-terraform-drift-console",
        "050-preview-settings",
        "051-pe-dualstack-adopt",
        "052-terraform-managed-asg",
        "053-member-barriers",
        "054-recovery-automerge",
        "055-terraform-member-imports",
        "056-preview-address-lists",
        "057-nsg-barriers",
        "059-left-members",
        "060-handover-markers",
      ]);
      // The replica that is still running cannot claim the Environment.
      await old.deploy(tenantId, envId);
      expect(
        (
          await sql`select owner from arm_environment_lease where environment_id=${envId} and owner is not null
            and expires_at>clock_timestamp()`.execute(db)
        ).rows,
      ).toEqual([]);
      expect(methods(fake)).toEqual([]);
      expect(
        (await sql`select from deployed_member`.execute(db)).rows,
      ).toHaveLength(0);

      await deploy(worker(fake), 1);
      const nsg = data.managedNsgId.toLowerCase();
      expect(methods(fake)).toEqual([
        "PUT " + asgId("admins"),
        "PUT " + asgId("batch"),
        "PUT " + nicId("vm-web1"),
        "PUT " + nicId("vm-web2"),
        "PUT " + nsg,
      ]);
      // The held NSG write continues in the same Deployment.
      expect(
        (
          await sql<{
            kind: string;
            status: string;
          }>`select kind,status from arm_resource_write where environment_id=${envId} and version=1 order by kind,id`.execute(
            db,
          )
        ).rows,
      ).toEqual([
        { kind: "createAsg", status: "confirmed" },
        { kind: "createAsg", status: "confirmed" },
        { kind: "updateNic", status: "confirmed" },
        { kind: "updateNic", status: "confirmed" },
        { kind: "updateNsg", status: "confirmed" },
      ]);
    } finally {
      await legacy.destroy();
    }
  },
);

/** Version 2 of the estate after Resource Graph stopped showing vm-web2 and
 * an Adopt took it out of batch. */
async function withoutWeb2(proven: boolean) {
  if (proven)
    await sql`insert into inventory_poll(environment_id,revision,facts,available)
      values(${envId},1,${JSON.stringify({ deletedMembers: [nicId("vm-web2")] })}::jsonb,false)`.execute(
      db,
    );
  const adopted = version(
    [object("admins", ["vm-web1"]), object("batch", [])],
    [rule("rdp", 101, asgId("admins"), 3389)],
  );
  await publish(2, {
    ...adopted,
    inventory: {
      ...adopted.inventory,
      subscriptions: [
        { id: "/subscriptions/" + subscriptionId, environmentId: envId },
      ],
      networkInterfaces: ["vm-web1", "vm-app1"].map((name) => ({
        id: nicId(name),
        name,
        ipForwarding: false,
        privateEndpointId: null,
        ipConfigurations: [
          { subnetId: zone.subnetId, address: ips[name] ?? "" },
        ],
      })),
    },
  });
}

it("records the leave of a deleted network interface without writing it", async () => {
  const fake = await estate();
  const jobs = worker(fake);
  await publish(1, v1);
  await deploy(jobs, 1);
  fake.history.length = 0;
  // Azure deleted vm-web2, and an ARM GET proved it with a 404.
  fake.resources.delete(nicId("vm-web2"));
  await withoutWeb2(true);
  await deploy(jobs, 2);
  expect(methods(fake)).toEqual([
    "PUT " + data.managedNsgId.toLowerCase(),
    "DELETE " + asgId("batch"),
  ]);
  expect(
    (
      await sql`select kind,lower(resource_id) id,value->'asgs' asgs,arm_state->'asgs' armed from deployed_member order by kind,resource_id`.execute(
        db,
      )
    ).rows,
  ).toEqual([
    { kind: "asg", id: asgId("admins"), asgs: null, armed: null },
    {
      kind: "nic",
      id: nicId("vm-web1"),
      asgs: [asgId("admins")],
      armed: [asgId("admins")],
    },
    { kind: "nic", id: nicId("vm-web2"), asgs: [], armed: [] },
  ]);
}, 60000);

it("writes the leave of a network interface that only Resource Graph lost", async () => {
  const fake = await estate();
  const jobs = worker(fake);
  await publish(1, v1);
  await deploy(jobs, 1);
  fake.history.length = 0;
  await withoutWeb2(false);
  await deploy(jobs, 2);
  expect(methods(fake)).toContain("PUT " + nicId("vm-web2"));
  expect(
    (
      await sql`select value->'asgs' asgs from deployed_member where kind='nic' and lower(resource_id)=${nicId("vm-web2")}`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ asgs: [] }]);
}, 60000);
