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
      { setId, revision: 1, token: "test", description: "Member steps" },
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
