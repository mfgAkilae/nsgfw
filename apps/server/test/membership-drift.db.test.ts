import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { sql } from "kysely";
import { runDriftCheck, sharedReadBudget, type DriftReader } from "@nsgfw/db";
import {
  armDifferences,
  azureEnvironmentAccess,
  azureRead,
  changedNetworkResources,
  deploymentArm,
} from "@nsgfw/azure";
import {
  armSecurityRules,
  createTranslationSnapshot,
  versionWriteState,
  type NsgRule,
  type TranslationSnapshot,
} from "@nsgfw/engine";
import type { AddressObject, Zone } from "@nsgfw/model";
import type { DriftReport } from "@nsgfw/model/deployments";
import type { NetworkObservation } from "@nsgfw/model/inventory";
import { driftFixture } from "../../../packages/azure/test/drift-fixture.js";
import { fakeCredential } from "../../../packages/azure/test/inventory-fixture.js";
import {
  ruleBaseValues,
  translationValues,
} from "../../../packages/db/src/version-values.js";
import { publishVersion } from "../../../packages/db/src/versions.js";
import { publicationLock } from "../../../packages/db/src/deployment-plan.js";
import { armDeploymentJobs } from "../src/arm-deployment.js";
import { driftJobs } from "../src/drift-worker.js";
import { recoveryDifferences } from "../src/recovery-differences.js";
import {
  verifyEnvironmentMembership,
  verifyInventoryReader,
} from "../src/network-inventory.js";
import {
  app,
  base,
  db,
  envId,
  inventory,
  options,
  origin,
  session,
  subscriptionId,
  tenantId,
  zone,
} from "./publication-fixture.js";

type HttpClient = NonNullable<Parameters<typeof azureRead>[2]>;
const actor = { id: randomUUID(), name: "Membership Drift fixture" };
const endpoint = "/api/deployments/drift";
const network =
  "/subscriptions/" +
  subscriptionId +
  "/resourcegroups/test/providers/microsoft.network/";
const nicId = (name: string) => network + "networkinterfaces/" + name;
const asgId = (name: string) =>
  network + "applicationsecuritygroups/asg-" + name + "-estate";
const external = network + "applicationsecuritygroups/asg-team-owned";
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
const first = createTranslationSnapshot(
  { ...base, zones: [zone, data] },
  {
    ...inventory,
    subnets: [zone, data].map((z) => ({
      id: z.subnetId,
      vnetId: z.vnetId,
      prefixes: z.prefixes,
      region: "eastus",
    })),
  },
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
    description: "membership Drift fixture",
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
// The network interfaces' Zone lets them out; data decides by membership.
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
      addresses: [{ subnetId: zone.subnetId, address: ips[name] ?? "" }],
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
// admins may reach data over RDP, batch over SQL.
const v1 = version(
  [object("admins", ["vm-web1"]), object("batch", ["vm-web2"])],
  [
    rule("rdp", 101, asgId("admins"), 3389),
    rule("sql", 102, asgId("batch"), 1433),
  ],
);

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
      { setId, revision: 1, token: "test", description: "Membership Drift" },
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

/** One fake ARM estate for the Deployment worker and the Drift poll. */
async function estate() {
  const fake = driftFixture(zone.subnetId);
  fake.control.synchronous = true;
  const deployed = versionWriteState({ ...first, nsgs: policies([]) });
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
              applicationSecurityGroups: [{ id: external }],
            },
          },
        ],
      },
    });
  // The ASGs a network interface write sent, in order.
  const sent: { nic: string; asgs: string[] }[] = [];
  const writer: HttpClient = {
    async sendRequest(request) {
      const path = new URL(request.url).pathname;
      if (
        request.method === "PUT" &&
        path.includes("/networkinterfaces/") &&
        typeof request.body === "string"
      ) {
        const body = JSON.parse(request.body) as {
          properties: {
            ipConfigurations: {
              properties: { applicationSecurityGroups: { id: string }[] };
            }[];
          };
        };
        sent.push({
          nic: path,
          asgs:
            body.properties.ipConfigurations[0]?.properties.applicationSecurityGroups.map(
              (a) => a.id.toLowerCase(),
            ) ?? [],
        });
      }
      return fake.writer.sendRequest(request);
    },
  };
  const budget = sharedReadBudget(db);
  const read = azureRead(fakeCredential, budget, fake.transport);
  const jobs = armDeploymentJobs(
    db,
    tenantId,
    azureEnvironmentAccess(tenantId, read),
    deploymentArm(fakeCredential, budget, writer),
    options.commitPrecheck,
  );
  const drift = driftJobs(
    db,
    tenantId,
    azureEnvironmentAccess(tenantId, read),
    read,
    deploymentArm(fakeCredential, budget, fake.transport),
  );
  return { fake, jobs, drift, sent };
}
type Estate = Awaited<ReturnType<typeof estate>>;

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
async function deploy(jobs: Estate["jobs"], number: number, status: string) {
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
/** A Drift poll that Resource Graph points at the given resources. */
async function poll(
  drift: Estate["drift"],
  fake: Estate["fake"],
  ...ids: string[]
) {
  await sql`update drift_check set polled_through=now()-interval '6 minutes' where environment_id=${envId}`.execute(
    db,
  );
  fake.changes(...ids);
  await drift.observe(tenantId, envId);
}
async function drifts() {
  return (
    await sql<{
      kind: string;
      resource_id: string;
      differences: { field: string; deployed: string; azure: string }[];
    }>`select kind,resource_id,differences from resource_drift where environment_id=${envId} order by kind,resource_id`.execute(
      db,
    )
  ).rows;
}
function nic(fake: Estate["fake"], name: string) {
  const resource = fake.resources.get(nicId(name));
  if (!resource) throw Error("Missing network interface " + name);
  const configs = resource.properties.ipConfigurations as {
    properties: { applicationSecurityGroups: { id: string }[] };
  }[];
  return {
    set(...asgs: string[]) {
      for (const config of configs)
        config.properties.applicationSecurityGroups = [
          { id: external },
          ...asgs.map((id) => ({ id })),
        ];
      resource.etag = '"portal-' + randomUUID() + '"';
    },
  };
}
const asgField = (name: string) => "applicationSecurityGroups/" + asgId(name);

it("reports a membership removed and one added in Azure as Drift of the network interface and the Managed ASG, and an unchanged poll stays quiet", async () => {
  const { fake, jobs, drift } = await estate();
  await publish(1, v1);
  await deploy(jobs, 1, "deployed");
  await drift.observe(tenantId, envId);
  expect(await drifts()).toEqual([]);

  // In the portal someone takes vm-web1 out of admins and puts vm-web2 in.
  nic(fake, "vm-web1").set();
  nic(fake, "vm-web2").set(asgId("batch"), asgId("admins"));
  await poll(drift, fake, nicId("vm-web1"), nicId("vm-web2"));
  expect(await drifts()).toEqual([
    {
      kind: "nic",
      resource_id: nicId("vm-web1"),
      differences: [
        { field: asgField("admins"), deployed: "true", azure: "false" },
      ],
    },
    {
      kind: "nic",
      resource_id: nicId("vm-web2"),
      differences: [
        { field: asgField("admins"), deployed: "false", azure: "true" },
      ],
    },
  ]);
  const detected = async () =>
    (
      await sql`select subject from audit_entry where action='resourceDrift' and result='detected' order by id`.execute(
        db,
      )
    ).rows;
  expect(await detected()).toEqual([
    { subject: nicId("vm-web1") },
    { subject: nicId("vm-web2") },
  ]);

  const viewer = randomUUID(),
    cookies = await session(viewer, false);
  await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by) values(${tenantId},${"zone:" + zone.id},'user',${viewer},'viewer','test')`.execute(
    db,
  );
  const report = await app.inject({ url: endpoint, cookies });
  expect(report.statusCode, report.body).toBe(200);
  expect(
    report
      .json<DriftReport>()
      .resources.map((r) => [r.kind, r.resourceId, r.zones, r.canResolve])
      .sort(),
  ).toEqual([
    ["nic", nicId("vm-web1"), [zone.name], false],
    ["nic", nicId("vm-web2"), [zone.name], false],
  ]);

  // Nothing changed in Azure: no new detection, no write.
  fake.history.length = 0;
  await poll(drift, fake, nicId("vm-web1"), nicId("vm-web2"));
  await poll(drift, fake);
  expect(await detected()).toHaveLength(2);
  expect(fake.history.filter((h) => h.method !== "GET")).toEqual([]);
  expect(await drifts()).toHaveLength(2);
}, 60000);

it("blocks a Deployment at Stage 2 that writes a network interface someone put into another Managed ASG", async () => {
  const { fake, jobs } = await estate();
  await publish(1, v1);
  await deploy(jobs, 1, "deployed");
  nic(fake, "vm-web2").set(asgId("batch"), asgId("admins"));
  fake.history.length = 0;
  // vm-web2 leaves batch; the write never touched admins before.
  await publish(
    2,
    version(
      [object("admins", ["vm-web1"])],
      [rule("rdp", 101, asgId("admins"), 3389)],
    ),
  );
  await deploy(jobs, 2, "failed");
  expect(await job()).toMatchObject({ error: "Drift: " + nicId("vm-web2") });
  expect(fake.history.filter((h) => h.method !== "GET")).toEqual([]);
}, 60000);

it("overwrites drifted membership in member steps: the editor's Overwrite closes first and opens after the Settle time, and is audited", async () => {
  const { fake, jobs, drift, sent } = await estate();
  await publish(1, v1);
  await deploy(jobs, 1, "deployed");
  await drift.observe(tenantId, envId);
  // vm-web1 moved from admins (RDP) to batch (SQL) in the portal.
  nic(fake, "vm-web1").set(asgId("batch"));
  await poll(drift, fake, nicId("vm-web1"));
  const editor = randomUUID(),
    cookies = await session(editor, false);
  await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by) values(${tenantId},${"zone:" + zone.id},'user',${editor},'viewer','test')`.execute(
    db,
  );
  const finding = (
    await app.inject({ url: endpoint, cookies })
  ).json<DriftReport>().resources[0];
  if (!finding) throw Error("Missing Drift finding");
  expect(finding).toMatchObject({
    kind: "nic",
    resourceId: nicId("vm-web1"),
    differences: [
      { field: asgField("admins"), deployed: "true", azure: "false" },
      { field: asgField("batch"), deployed: "false", azure: "true" },
    ],
  });
  const send = () =>
    app.inject({
      method: "POST",
      url: endpoint + "/overwrite",
      headers: { origin },
      cookies,
      payload: {
        environmentId: envId,
        resourceId: finding.resourceId,
        checkedAt: finding.checkedAt,
      },
    });
  expect((await send()).statusCode).toBe(403);
  await sql`update scope_assignment set role='editor' where principal_id=${editor}`.execute(
    db,
  );
  expect((await send()).statusCode).toBe(202);
  expect((await send()).statusCode).toBe(409);

  sent.length = 0;
  await expect
    .poll(
      async () => {
        await jobs.deploy(tenantId, envId);
        return (
          await sql<{
            id: string;
            status: string;
          }>`select id,status from arm_resource_write where id like 'overwrite/%' order by position`.execute(
            db,
          )
        ).rows.map((r) => r.status);
      },
      { timeout: 25000, interval: 100 },
    )
    .toEqual(["confirmed", "confirmed"]);
  // Leaving batch only closes SQL and goes first; joining admins opens RDP
  // and goes last. In between vm-web1 is in neither, which opens nothing.
  expect(sent).toEqual([
    { nic: nicId("vm-web1"), asgs: [external] },
    { nic: nicId("vm-web1"), asgs: [external, asgId("admins")] },
  ]);
  const { rows: steps } = await sql<{
    id: string;
    started: Date;
    succeeded: Date;
    dependencies: { id: string; seconds: number }[];
  }>`select id,retry_started_at started,succeeded_at succeeded,dependencies from arm_resource_write
    where id like 'overwrite/%' order by position`.execute(db);
  const [closing, opening] = steps;
  if (!closing || !opening) throw Error("Missing member steps");
  expect(closing.id).toBe(opening.id + "/1");
  expect(opening.dependencies).toMatchObject([{ id: closing.id, seconds: 1 }]);
  expect(
    opening.started.getTime() - closing.succeeded.getTime(),
  ).toBeGreaterThanOrEqual(1000);
  expect(await drifts()).toEqual([]);
  expect(
    (
      await sql`select "actorId",result from audit_entry where action='overwriteDrift' and subject=${nicId("vm-web1")}`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ actorId: editor, result: "queued" }]);
  expect(
    (
      await sql`select value->'asgs' asgs from deployed_member where kind='nic' and lower(resource_id)=${nicId("vm-web1")}`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ asgs: [asgId("admins")] }]);
}, 60000);

it("re-creates a deleted Managed ASG before its member joins again", async () => {
  const { fake, jobs, drift, sent } = await estate();
  await publish(1, v1);
  await deploy(jobs, 1, "deployed");
  await drift.observe(tenantId, envId);
  // Azure lets an ASG go only without members.
  nic(fake, "vm-web2").set();
  fake.resources.delete(asgId("batch"));
  await poll(drift, fake, nicId("vm-web2"), asgId("batch"));
  expect(await drifts()).toEqual([
    {
      kind: "asg",
      resource_id: asgId("batch"),
      differences: [{ field: "resource", deployed: "true", azure: "false" }],
    },
    {
      kind: "nic",
      resource_id: nicId("vm-web2"),
      differences: [
        { field: asgField("batch"), deployed: "true", azure: "false" },
      ],
    },
  ]);
  const cookies = await session(randomUUID());
  const report = (
    await app.inject({ url: endpoint, cookies })
  ).json<DriftReport>();
  for (const id of [asgId("batch"), nicId("vm-web2")]) {
    const finding = report.resources.find((r) => r.resourceId === id);
    if (!finding) throw Error("Missing Drift finding " + id);
    const response = await app.inject({
      method: "POST",
      url: endpoint + "/overwrite",
      headers: { origin },
      cookies,
      payload: {
        environmentId: envId,
        resourceId: id,
        checkedAt: finding.checkedAt,
      },
    });
    expect(response.statusCode, response.body).toBe(202);
  }
  fake.history.length = 0;
  sent.length = 0;
  await expect
    .poll(
      async () => {
        await jobs.deploy(tenantId, envId);
        return (
          await sql<{
            status: string;
          }>`select status from arm_resource_write where id like 'overwrite/%' order by position`.execute(
            db,
          )
        ).rows.map((r) => r.status);
      },
      { timeout: 25000, interval: 100 },
    )
    .toEqual(["confirmed", "confirmed"]);
  expect(
    fake.history
      .filter((h) => h.method !== "GET")
      .map((h) => h.method + " " + h.id),
  ).toEqual(["PUT " + asgId("batch"), "PUT " + nicId("vm-web2")]);
  expect(sent).toEqual([
    { nic: nicId("vm-web2"), asgs: [external, asgId("batch")] },
  ]);
  expect(
    typeof fake.resources.get(asgId("batch"))?.tags?.["nsgfw-managed-by"],
  ).toBe("string");
  expect(await drifts()).toEqual([]);
}, 60000);

it("shows Managed ASGs as known tool resources in Recovery and overwrites membership there in member steps", async () => {
  const { fake, jobs, drift, sent } = await estate();
  await publish(1, v1);
  await deploy(jobs, 1, "deployed");
  await drift.observe(tenantId, envId);
  nic(fake, "vm-web1").set();
  await poll(drift, fake, nicId("vm-web1"));
  await sql`update instance_recovery set since=now(), reason='test'`.execute(
    db,
  );
  const admin = randomUUID(),
    cookies = await session(admin);
  const report = (
    await app.inject({ url: endpoint, cookies })
  ).json<DriftReport>();
  expect(report.overwriteMode).toBe("recovery");
  const finding = report.resources[0];
  if (!finding || !report.recoverySince) throw Error("Missing Drift finding");

  // Azure still holds both Managed ASGs with this Instance's markers.
  const asgs = (
    await sql<{
      id: string;
      state: { location: string; tags: Record<string, string> };
    }>`select resource_id id,arm_state state from deployed_member where kind='asg'`.execute(
      db,
    )
  ).rows;
  const differences = await recoveryDifferences(
    db,
    tenantId,
    [{ scope: "instance", role: "admin" }],
    () =>
      Promise.resolve(
        asgs.map((a) => ({
          id: a.id,
          type: "microsoft.network/applicationsecuritygroups",
          location: a.state.location,
          tags: a.state.tags,
          properties: {},
        })),
      ),
  );
  expect(differences.filter((d) => d.group === "unknown")).toEqual([]);
  expect(differences.map((d) => d.resourceId)).not.toContain(asgId("admins"));
  expect(
    differences.find((d) => d.resourceId === nicId("vm-web1")),
  ).toMatchObject({
    group: "changed",
    database: { kind: "nic", asgs: [asgId("admins")] },
    azure: { applicationSecurityGroups: [] },
    selection: { checkedAt: finding.checkedAt },
  });

  const response = await app.inject({
    method: "POST",
    url: endpoint + "/overwrite",
    headers: { origin },
    cookies,
    payload: {
      environmentId: envId,
      resourceId: finding.resourceId,
      checkedAt: finding.checkedAt,
      recoveryConfirmed: true,
      recoverySince: report.recoverySince,
    },
  });
  expect(response.statusCode, response.body).toBe(202);
  sent.length = 0;
  await expect
    .poll(
      async () => {
        await jobs.deploy(tenantId, envId);
        return sent;
      },
      { timeout: 25000, interval: 100 },
    )
    .toEqual([{ nic: nicId("vm-web1"), asgs: [external, asgId("admins")] }]);
  await expect
    .poll(
      async () => {
        await jobs.deploy(tenantId, envId);
        return drifts();
      },
      { timeout: 10000, interval: 100 },
    )
    .toEqual([]);
  await sql`update instance_recovery set since=null, reason=null`.execute(db);
}, 60000);

it("finds a network interface the tool never wrote in a Managed ASG through the inventory and takes it out again", async () => {
  const { fake, jobs, drift, sent } = await estate();
  await publish(1, v1);
  await deploy(jobs, 1, "deployed");
  await drift.observe(tenantId, envId);
  // vm-app1 was never a member. In the portal someone puts it into admins.
  nic(fake, "vm-app1").set(asgId("admins"));
  const {
    rows: [instance],
  } = await sql<{ id: string }>`select id from nsgfw_instance`.execute(db);
  if (!instance) throw Error("Missing Instance");
  const member = (name: string) => ({
    id: nicId(name),
    addresses: [{ subnetId: zone.subnetId, address: ips[name] ?? "" }],
  });
  const observed: NetworkObservation = {
    externalAsgs: [
      {
        id: asgId("admins"),
        owner: instance.id,
        members: ["vm-app1", "vm-web1"].map(member),
        ipv6OnlyMemberIds: [],
      },
      {
        id: asgId("batch"),
        owner: instance.id,
        members: [member("vm-web2")],
        ipv6OnlyMemberIds: [],
      },
    ],
    vnets: [
      {
        id: zone.vnetId,
        name: "estate",
        region: "eastus",
        addressSpaces: ["10.0.0.0/16"],
        peerings: [],
      },
    ],
    subnets: [zone, data].map((z) => ({
      id: z.subnetId,
      name: z.id,
      vnetId: z.vnetId,
      region: "eastus",
      prefixes: z.prefixes,
      nsgId: z.managedNsgId,
      privateEndpointNetworkPolicies: "Enabled" as const,
      privateEndpointIps: [],
      reasons: [],
    })),
    networkInterfaces: Object.entries(ips).map(([name, ip]) => ({
      id: nicId(name),
      name,
      ipForwarding: false,
      privateEndpointId: null,
      ipConfigurations: [{ subnetId: zone.subnetId, address: ip }],
    })),
    privateEndpoints: [],
    privateEndpointSubnetIds: [],
  };
  const budget = sharedReadBudget(db);
  const read = azureRead(fakeCredential, budget, fake.transport);
  const azure = azureEnvironmentAccess(tenantId, read);
  const arm = deploymentArm(fakeCredential, budget, fake.transport);
  // Resource Graph reports no change for vm-app1; only the inventory shows it.
  const reader: DriftReader = {
    inventory: () => Promise.resolve(observed),
    authorizeMembership: (env) => verifyEnvironmentMembership(azure, env),
    authorize: (env) => verifyInventoryReader(azure, env),
    changes: (subscriptions, since, until) =>
      changedNetworkResources(read, subscriptions, since, until),
    securityLayers: () => Promise.reject(new Error("Not observed.")),
    async observe(id, target) {
      return target ? armDifferences(await arm.get(id), target) : [];
    },
  };
  await sql`update drift_check set polled_through=now()-interval '6 minutes' where environment_id=${envId}`.execute(
    db,
  );
  fake.changes();
  await runDriftCheck(db, tenantId, envId, reader);
  expect(await drifts()).toEqual([
    {
      kind: "nic",
      resource_id: nicId("vm-app1"),
      differences: [
        { field: asgField("admins"), deployed: "false", azure: "true" },
      ],
    },
  ]);
  const editor = randomUUID(),
    cookies = await session(editor, false);
  await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by) values(${tenantId},${"zone:" + zone.id},'user',${editor},'editor','test')`.execute(
    db,
  );
  const finding = (
    await app.inject({ url: endpoint, cookies })
  ).json<DriftReport>().resources[0];
  expect(finding).toMatchObject({
    kind: "nic",
    resourceId: nicId("vm-app1"),
    zones: [zone.name],
    canResolve: true,
  });
  if (!finding) throw Error("Missing Drift finding");
  const response = await app.inject({
    method: "POST",
    url: endpoint + "/overwrite",
    headers: { origin },
    cookies,
    payload: {
      environmentId: envId,
      resourceId: finding.resourceId,
      checkedAt: finding.checkedAt,
    },
  });
  expect(response.statusCode, response.body).toBe(202);
  sent.length = 0;
  await expect
    .poll(
      async () => {
        await jobs.deploy(tenantId, envId);
        return drifts();
      },
      { timeout: 25000, interval: 100 },
    )
    .toEqual([]);
  // Leaving admins only closes RDP: one write in the first member step.
  expect(sent).toEqual([{ nic: nicId("vm-app1"), asgs: [external] }]);
  expect(
    (
      await sql`select id from arm_resource_write where id like 'overwrite/%'`.execute(
        db,
      )
    ).rows,
  ).toHaveLength(1);
}, 60000);
