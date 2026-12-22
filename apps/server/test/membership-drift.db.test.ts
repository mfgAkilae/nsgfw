import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { sql } from "kysely";
import {
  pendingHandoverMarkers,
  runDriftCheck,
  saveNetworkRead,
  sharedReadBudget,
  verifyHandoverMarkers,
  type DriftReader,
} from "@nsgfw/db";
import {
  armDifferences,
  armMemberEvidence,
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
import type { DeploymentSummary, DriftReport } from "@nsgfw/model/deployments";
import type {
  NetworkObservation,
  ObservedExternalAsg,
} from "@nsgfw/model/inventory";
import {
  armStatusFixture,
  type ArmAnswer,
} from "../../../packages/azure/test/arm-status-fixture.js";
import { driftFixture } from "../../../packages/azure/test/drift-fixture.js";
import { fakeCredential } from "../../../packages/azure/test/inventory-fixture.js";
import {
  ruleBaseValues,
  translationValues,
} from "../../../packages/db/src/version-values.js";
import { publishVersion } from "../../../packages/db/src/versions.js";
import { publicationLock } from "../../../packages/db/src/deployment-plan.js";
import { memberDriftBaseline } from "../../../packages/db/src/member-drift.js";
import { up as transferMarkers } from "../../../packages/db/src/migrations/060-handover-markers.js";
import { up as releaseLeftMembers } from "../../../packages/db/src/migrations/059-left-members.js";
import { applyHandover } from "../src/recovery-handover.js";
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

import { copyInstance } from "./recovery-fixture.js";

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
  addresses: AddressObject[],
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

async function publish(
  number: number,
  snapshot: TranslationSnapshot,
  previous = number - 1,
) {
  const setId = randomUUID();
  await db.transaction().execute(async (trx) => {
    await publicationLock.execute(trx);
    await sql`insert into user_preferences(tenant_id,object_id) values(${tenantId},${actor.id}) on conflict do nothing`.execute(
      trx,
    );
    await sql`insert into change_set(id,tenant_id,owner_id,base_version,revision) values(${setId},${tenantId},${actor.id},${previous},1)`.execute(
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
  // The ASGs of every IP configuration a network interface write sent.
  const configs: { nic: string; configs: Record<string, string[]> }[] = [];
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
              name: string;
              properties: { applicationSecurityGroups?: { id: string }[] };
            }[];
          };
        };
        const asgs = (config?: (typeof body.properties.ipConfigurations)[0]) =>
          config?.properties.applicationSecurityGroups?.map((a) =>
            a.id.toLowerCase(),
          ) ?? [];
        sent.push({
          nic: path,
          asgs: asgs(body.properties.ipConfigurations[0]),
        });
        configs.push({
          nic: path,
          configs: Object.fromEntries(
            body.properties.ipConfigurations.map((c) => [c.name, asgs(c)]),
          ),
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
  return { fake, jobs, drift, sent, configs };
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
const ipv6Field = (name: string) =>
  "ipv6ApplicationSecurityGroups/" + asgId(name);

/** An NSG rule between two Managed ASGs on any port. */
function pair(
  name: string,
  priority: number,
  access: "allow" | "deny",
  source: string,
  destination: string,
): NsgRule {
  return {
    ...rule(name, priority, asgId(source), "*"),
    access,
    destination: [asgId(destination)],
    destinationPartition: ["asg", 1],
  };
}
/** A Version whose rules sit on the Zone that holds the network interfaces. */
function zoneVersion(
  addresses: ManagedObject[],
  inbound: NsgRule[],
): TranslationSnapshot {
  return {
    ...first,
    base: { ...first.base, addresses },
    nsgs: first.nsgs.map((n) =>
      n.zoneId === zone.id
        ? {
            ...n,
            inbound: [...inbound, ...n.inbound],
            outbound: [egress, ...n.outbound],
          }
        : n,
    ),
  };
}
type Cookies = Awaited<ReturnType<typeof session>>;
async function report(cookies: Cookies) {
  const response = await app.inject({ url: endpoint, cookies });
  expect(response.statusCode, response.body).toBe(200);
  return response.json<DriftReport>();
}
function finding(drift: DriftReport, id: string) {
  const item = drift.resources.find((r) => r.resourceId === id);
  if (!item) throw Error("Missing Drift finding " + id);
  return item;
}
function overwrite(cookies: Cookies, item: DriftReport["resources"][number]) {
  return app.inject({
    method: "POST",
    url: endpoint + "/overwrite",
    headers: { origin },
    cookies,
    payload: {
      environmentId: envId,
      resourceId: item.resourceId,
      checkedAt: item.checkedAt,
    },
  });
}
async function overwriteWrites() {
  return (
    await sql<{
      id: string;
      resource: string;
      status: string;
      started: Date | null;
      succeeded: Date | null;
    }>`select id,lower(resource_id) resource,status,retry_started_at started,succeeded_at succeeded
      from arm_resource_write where id like 'overwrite/%' order by position`.execute(
      db,
    )
  ).rows;
}
async function settleOverwrites(jobs: Estate["jobs"]) {
  await expect
    .poll(
      async () => {
        await jobs.deploy(tenantId, envId);
        const writes = await overwriteWrites();
        return (
          writes.length > 0 &&
          writes.every((w) =>
            ["confirmed", "failed", "superseded"].includes(w.status),
          )
        );
      },
      { timeout: 25000, interval: 100 },
    )
    .toBe(true);
}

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
    overwrites: [nicId("vm-web1")],
    flowPreview: [{ opens: true }],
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

const scaleSetNic =
  "/subscriptions/" +
  subscriptionId +
  "/resourcegroups/test/providers/microsoft.compute/virtualmachinescalesets/pool/virtualmachines/0/networkinterfaces/pool-nic";
const ipConfigurations = (ip: string, asgs: string[]) => [
  {
    name: "primary",
    properties: {
      privateIPAddress: ip,
      privateIPAddressVersion: "IPv4",
      subnet: { id: zone.subnetId },
      applicationSecurityGroups: asgs.map((id) => ({ id })),
    },
  },
];
/** The scale set's model puts its interface into the given ASGs. */
function scaleSetInterface(fake: Estate["fake"], ...asgs: string[]) {
  fake.resources.set(scaleSetNic, {
    id: scaleSetNic,
    etag: '"pool-' + randomUUID() + '"',
    location: "eastus",
    properties: {
      provisioningState: "Succeeded",
      ipConfigurations: ipConfigurations("10.0.0.9", asgs),
    },
  });
}
/** Resource Graph lists the estate: ASGs with their owner, and network
 * interfaces with their ASGs. */
function inventoryRows(
  fake: Estate["fake"],
  asgs: Record<string, string>,
  members: Record<string, string[]>,
) {
  const row = (id: string, type: string, properties: object, tags = {}) => ({
    id,
    name: id.split("/").at(-1),
    type,
    location: "eastus",
    properties,
    tags,
  });
  fake.inventoryRows.splice(
    0,
    Infinity,
    row(
      "/subscriptions/" + subscriptionId,
      "microsoft.resources/subscriptions",
      {},
    ),
    row(
      "/subscriptions/" + subscriptionId + "/resourcegroups/test",
      "microsoft.resources/subscriptions/resourcegroups",
      {},
    ),
    ...Object.entries(asgs).map(([id, owner]) =>
      row(
        id,
        "microsoft.network/applicationsecuritygroups",
        {},
        { "nsgfw-managed-by": owner },
      ),
    ),
    row(external, "microsoft.network/applicationsecuritygroups", {}),
    row(zone.vnetId, "microsoft.network/virtualnetworks", {
      virtualNetworkPeerings: [],
      addressSpace: { addressPrefixes: ["10.0.0.0/16"] },
      subnets: [zone, data].map((z) => ({
        id: z.subnetId,
        name: z.subnetId.split("/").at(-1),
        properties: {
          addressPrefix: z.prefixes[0],
          networkSecurityGroup: { id: z.managedNsgId },
          privateEndpointNetworkPolicies: "Enabled",
        },
      })),
    }),
    ...Object.entries(members).map(([id, held]) =>
      row(
        id,
        id === scaleSetNic
          ? "microsoft.compute/virtualmachinescalesets/virtualmachines/networkinterfaces"
          : "microsoft.network/networkinterfaces",
        {
          enableIPForwarding: false,
          ipConfigurations: ipConfigurations(
            ips[id.split("/").at(-1) ?? ""] ?? "10.0.0.9",
            held,
          ),
        },
      ),
    ),
  );
}

it("reports a scale-set interface in a Managed ASG as Drift the tool never writes, and the rest of the Environment stays checked and overwritable", async () => {
  const { fake, jobs, drift, sent } = await estate();
  await publish(1, v1);
  await deploy(jobs, 1, "deployed");
  await drift.observe(tenantId, envId);
  scaleSetInterface(fake, asgId("admins"));
  const instance = await instanceId();
  const listed = (app1: string[]) => {
    inventoryRows(
      fake,
      { [asgId("admins")]: instance, [asgId("batch")]: instance },
      {
        [nicId("vm-web1")]: [asgId("admins")],
        [nicId("vm-web2")]: [asgId("batch")],
        [nicId("vm-app1")]: app1,
        [scaleSetNic]: [asgId("admins")],
      },
    );
  };
  listed([]);
  const dataNsg = fake.resources.get(data.managedNsgId);
  if (!dataNsg) throw Error("Missing NSG");
  dataNsg.properties.securityRules = [];
  await poll(drift, fake, data.managedNsgId);
  expect(
    (
      await sql`select unavailable,polled_through>now()-interval '1 minute' polled from drift_check where environment_id=${envId}`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ unavailable: false, polled: true }]);
  const editor = randomUUID(),
    cookies = await session(editor, false);
  await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by) values(${tenantId},'instance','user',${editor},'editor','test')`.execute(
    db,
  );
  const shown = await report(cookies);
  expect(shown.unavailable).toEqual([]);
  const member = finding(shown, scaleSetNic);
  expect(member).toMatchObject({
    kind: "nic",
    canResolve: false,
    scaleSet: true,
    zones: [zone.name],
    differences: [
      { field: asgField("admins"), deployed: "false", azure: "true" },
    ],
  });
  expect(member).not.toHaveProperty("overwrites");
  expect((await overwrite(cookies, member)).statusCode).toBe(409);
  // The NSG in the same VNet does not wait for a membership nsgfw cannot end.
  sent.length = 0;
  const nsg = await overwrite(cookies, finding(shown, data.managedNsgId));
  expect(nsg.statusCode, nsg.body).toBe(202);
  await settleOverwrites(jobs);
  // A membership Overwrite in the VNet leaves the scale-set interface alone.
  nic(fake, "vm-app1").set(asgId("admins"));
  listed([external, asgId("admins")]);
  await poll(drift, fake, nicId("vm-app1"));
  expect((await drifts()).map((d) => d.resource_id)).toEqual([
    scaleSetNic,
    nicId("vm-app1"),
  ]);
  const app1 = finding(await report(cookies), nicId("vm-app1"));
  expect(app1).toMatchObject({
    canResolve: true,
    overwrites: [nicId("vm-app1")],
  });
  const membership = await overwrite(cookies, app1);
  expect(membership.statusCode, membership.body).toBe(202);
  await settleOverwrites(jobs);
  expect((await overwriteWrites()).map((w) => [w.resource, w.status])).toEqual([
    [data.managedNsgId, "confirmed"],
    [nicId("vm-app1"), "confirmed"],
  ]);
  expect(sent).toEqual([{ nic: nicId("vm-app1"), asgs: [external] }]);
}, 60000);

it("restores every drifted membership of the VNet in one member-step plan, so a deny never lapses in between", async () => {
  const { fake, jobs, drift, sent } = await estate();
  // x may not reach y and p may not reach q; the VNet reaches the rest.
  await publish(
    1,
    zoneVersion(
      [
        object("x", ["vm-web1"]),
        object("y", ["vm-web2"]),
        object("p", ["vm-app1"]),
        object("q", ["vm-app1"]),
      ],
      [
        pair("deny-xy", 101, "deny", "x", "y"),
        pair("deny-pq", 110, "deny", "p", "q"),
        rule("allow-vnet", 200, "10.0.0.0/16", "*", false),
      ],
    ),
  );
  await deploy(jobs, 1, "deployed");
  await drift.observe(tenantId, envId);
  // In the portal vm-web1 moves from x to p and vm-web2 from y to q. p → q
  // still denies vm-web1 → vm-web2, so nothing is open in Azure either.
  nic(fake, "vm-web1").set(asgId("p"));
  nic(fake, "vm-web2").set(asgId("q"));
  await poll(drift, fake, nicId("vm-web1"), nicId("vm-web2"));
  expect((await drifts()).map((d) => d.resource_id)).toEqual([
    nicId("vm-web1"),
    nicId("vm-web2"),
  ]);
  const cookies = await session(randomUUID());
  const item = finding(await report(cookies), nicId("vm-web1"));
  expect(item.overwrites).toEqual([nicId("vm-web1"), nicId("vm-web2")]);
  const response = await overwrite(cookies, item);
  expect(response.statusCode, response.body).toBe(202);
  expect(
    (
      await sql`select subject,result from audit_entry where action='overwriteDrift' order by id`.execute(
        db,
      )
    ).rows,
  ).toEqual([
    { subject: nicId("vm-web1"), result: "queued" },
    { subject: nicId("vm-web2"), result: "queued" },
  ]);
  sent.length = 0;
  await settleOverwrites(jobs);
  // The joins only add denies and go first. Leaving p or q would lift the
  // deny that still holds in Azure, so the leaves wait for the joins.
  expect(sent.slice(0, 2)).toEqual(
    expect.arrayContaining([
      { nic: nicId("vm-web1"), asgs: [external, asgId("p"), asgId("x")] },
      { nic: nicId("vm-web2"), asgs: [external, asgId("q"), asgId("y")] },
    ]),
  );
  expect(sent.slice(2)).toEqual(
    expect.arrayContaining([
      { nic: nicId("vm-web1"), asgs: [external, asgId("x")] },
      { nic: nicId("vm-web2"), asgs: [external, asgId("y")] },
    ]),
  );
  expect(sent).toHaveLength(4);
  expect((await overwriteWrites()).map((w) => w.status)).toEqual([
    "confirmed",
    "confirmed",
    "confirmed",
    "confirmed",
  ]);
  await expect
    .poll(
      async () => {
        await jobs.deploy(tenantId, envId);
        return drifts();
      },
      { timeout: 10000, interval: 100 },
    )
    .toEqual([]);
}, 60000);

it("takes a membership someone added to another network interface out before the Overwrite opens a flow to it", async () => {
  const { fake, jobs, drift, sent } = await estate();
  // Only x may reach y; z only reaches itself; the VNet reaches nothing else.
  await publish(
    1,
    zoneVersion(
      [
        object("x", ["vm-web1"]),
        object("y", ["vm-app1"]),
        object("z", ["vm-web2"]),
      ],
      [
        pair("allow-xy", 101, "allow", "x", "y"),
        pair("allow-zz", 102, "allow", "z", "z"),
        {
          ...rule("deny-vnet", 300, "10.0.0.0/16", "*", false),
          access: "deny",
        },
      ],
    ),
  );
  await deploy(jobs, 1, "deployed");
  await drift.observe(tenantId, envId);
  // vm-web1 left x and vm-web2 joined y in the portal.
  nic(fake, "vm-web1").set();
  nic(fake, "vm-web2").set(asgId("z"), asgId("y"));
  await poll(drift, fake, nicId("vm-web1"), nicId("vm-web2"));
  const cookies = await session(randomUUID());
  const item = finding(await report(cookies), nicId("vm-web1"));
  expect(item.overwrites).toEqual([nicId("vm-web1"), nicId("vm-web2")]);
  expect((await overwrite(cookies, item)).statusCode).toBe(202);
  sent.length = 0;
  await settleOverwrites(jobs);
  // Joining x would open vm-web1 → vm-web2 while vm-web2 is still in y.
  expect(sent).toEqual([
    { nic: nicId("vm-web2"), asgs: [external, asgId("z")] },
    { nic: nicId("vm-web1"), asgs: [external, asgId("x")] },
  ]);
  const [leave, join] = await overwriteWrites();
  if (!leave?.succeeded || !join?.started) throw Error("Missing member steps");
  expect(join.started.getTime() - leave.succeeded.getTime()).toBeGreaterThan(
    999,
  );
}, 60000);

/** Deploys blue and green with the network interfaces' membership swapped in
 * Azure and requests the Overwrite. Leaving blue or green only closes and
 * joining one opens, both into data. The network interfaces' own NSG
 * references both, so every leave bounds every join (issue 221). */
async function membershipSwap(estate: Estate) {
  const { fake, jobs, drift } = estate;
  const swapped = zoneVersion(
    [object("blue", ["vm-app1"]), object("green", ["vm-web1", "vm-web2"])],
    [
      rule("blue-metrics", 101, asgId("blue"), 9100),
      rule("green-metrics", 102, asgId("green"), 9101),
    ],
  );
  await publish(1, {
    ...swapped,
    nsgs: swapped.nsgs.map((n) =>
      n.zoneId === data.id
        ? {
            ...n,
            inbound: [
              rule("blue-pg", 101, asgId("blue"), 5432),
              rule("green-sql", 102, asgId("green"), 1433),
              ...n.inbound,
            ],
          }
        : n,
    ),
  });
  await deploy(jobs, 1, "deployed");
  await drift.observe(tenantId, envId);
  nic(fake, "vm-web1").set(asgId("blue"));
  nic(fake, "vm-web2").set(asgId("blue"));
  nic(fake, "vm-app1").set(asgId("green"));
  await poll(drift, fake, nicId("vm-web1"), nicId("vm-web2"), nicId("vm-app1"));
  const cookies = await session(randomUUID());
  const item = finding(await report(cookies), nicId("vm-web1"));
  expect(item.overwrites).toHaveLength(3);
  expect((await overwrite(cookies, item)).statusCode).toBe(202);
}
async function overwriteSteps() {
  return (
    await sql<{
      id: string;
      kind: string;
      resource: string;
      status: string;
      error: string | null;
      started: Date | null;
      succeeded: Date | null;
      dependencies: { id: string; wait: string; seconds: number }[];
    }>`select id,kind,lower(resource_id) resource,status,error,retry_started_at started,succeeded_at succeeded,dependencies
      from arm_resource_write where id like 'overwrite/%' order by position`.execute(
      db,
    )
  ).rows;
}
/** The Deployment history shows one row per Overwrite with all its writes. */
async function overwriteHistory() {
  const response = await app.inject({
    url: "/api/deployments",
    cookies: await session(randomUUID()),
  });
  return response
    .json<DeploymentSummary[]>()
    .filter((row) => row.overwriteId)
    .map((row) => [
      row.status,
      row.confirmedWrites,
      row.totalWrites,
      row.error,
    ]);
}

it("restores a membership swap of a whole VNet through one barrier row, which waits for every leave and holds every join a Settle time", async () => {
  const swap = await estate();
  const { jobs, sent } = swap;
  await membershipSwap(swap);
  expect(await overwriteHistory()).toEqual([["queued", 0, 1, null]]);
  sent.length = 0;
  // The joins still wait for the Settle time of the leaves.
  await expect
    .poll(
      async () => {
        await jobs.deploy(tenantId, envId);
        return overwriteHistory();
      },
      { timeout: 10000, interval: 100 },
    )
    .toEqual([["running", 3, 6, null]]);
  await settleOverwrites(jobs);
  expect(await overwriteHistory()).toEqual([["deployed", 6, 6, null]]);
  const steps = await overwriteSteps();
  const barrier = steps.find((w) => w.kind === "memberBarrier");
  if (!barrier?.succeeded) throw Error("No confirmed barrier row");
  const index = steps.indexOf(barrier);
  const leaves = steps.slice(0, index),
    joins = steps.slice(index + 1);
  const root = steps.at(-1)?.id ?? "";
  expect(barrier.id).toBe(root + "/barrier-1");
  expect(steps.map((w) => w.status)).toEqual(steps.map(() => "confirmed"));
  expect([leaves.length, joins.length]).toEqual([3, 3]);
  // One dependency per write before and one per write after, not one per pair.
  expect(barrier.dependencies.map((d) => [d.id, d.wait, d.seconds])).toEqual(
    leaves.map((w) => [w.id, "succeeded", 0]),
  );
  for (const join of joins)
    expect(join.dependencies.map((d) => [d.id, d.wait, d.seconds])).toEqual([
      [barrier.id, "settle", 1],
    ]);
  const last = Math.max(...leaves.map((w) => w.succeeded?.getTime() ?? 0));
  expect(barrier.succeeded.getTime()).toBe(last);
  for (const join of joins)
    expect((join.started?.getTime() ?? 0) - last).toBeGreaterThanOrEqual(1000);
  expect(
    sent
      .slice(0, 3)
      .map((s) => s.nic)
      .sort(),
  ).toEqual(["vm-app1", "vm-web1", "vm-web2"].map(nicId).sort());
  expect(sent).toHaveLength(6);
  // The barrier is no write of the Audit log.
  expect(
    (
      await sql`select from audit_entry where subject like ${"%" + barrier.id + "%"}`.execute(
        db,
      )
    ).rows,
  ).toEqual([]);
  await expect
    .poll(
      async () => {
        await jobs.deploy(tenantId, envId);
        return drifts();
      },
      { timeout: 10000, interval: 100 },
    )
    .toEqual([]);
}, 60000);

it("fails the barrier of a membership Overwrite whose leave failed as a dependency without an Audit entry, and holds every join", async () => {
  const swap = await estate();
  const { fake, jobs, sent } = swap;
  await membershipSwap(swap);
  // Someone changes vm-web1 between the read and the PUT of its leave.
  const send = fake.writer.sendRequest.bind(fake.writer);
  let changed = false;
  fake.writer.sendRequest = (request) => {
    const web1 = fake.resources.get(nicId("vm-web1"));
    if (
      !changed &&
      request.method === "PUT" &&
      new URL(request.url).pathname === nicId("vm-web1") &&
      web1
    ) {
      changed = true;
      web1.etag = '"portal-' + randomUUID() + '"';
    }
    return send(request);
  };
  sent.length = 0;
  await settleOverwrites(jobs);
  const steps = await overwriteSteps();
  const barrier = steps.find((w) => w.kind === "memberBarrier");
  if (!barrier) throw Error("No barrier row");
  const index = steps.indexOf(barrier);
  const leaves = steps.slice(0, index),
    joins = steps.slice(index + 1);
  expect(leaves.map((w) => [w.resource, w.status, w.error]).sort()).toEqual(
    [
      [nicId("vm-app1"), "confirmed", null],
      [nicId("vm-web1"), "failed", "ARM HTTP 412"],
      [nicId("vm-web2"), "confirmed", null],
    ].sort(),
  );
  expect([barrier.status, barrier.error]).toEqual([
    "failed",
    "Dependency failed.",
  ]);
  expect(joins.map((w) => [w.status, w.error])).toEqual(
    joins.map(() => ["failed", "Dependency failed."]),
  );
  expect(await overwriteHistory()).toEqual([["failed", 2, 6, "ARM HTTP 412"]]);
  // Only the leaves went to Azure.
  expect(sent.map((s) => s.nic).sort()).toEqual(
    ["vm-app1", "vm-web1", "vm-web2"].map(nicId).sort(),
  );
  // The barrier is no write of the Audit log, the joins are.
  expect(
    (
      await sql`select from audit_entry where subject like ${"%" + barrier.id + "%"}`.execute(
        db,
      )
    ).rows,
  ).toEqual([]);
  for (const join of joins)
    expect(
      (
        await sql<{
          result: string;
        }>`select result from audit_entry where subject ilike ${"%updateNic " + join.resource}
          and reason='Dependency failed.'`.execute(db)
      ).rows,
    ).toHaveLength(1);
}, 60000);

it("locks a membership Overwrite while NSG Drift or unfinished writes are open in the VNet, and an NSG Overwrite while membership Drift is", async () => {
  const { fake, jobs, drift } = await estate();
  await publish(1, v1);
  await deploy(jobs, 1, "deployed");
  await drift.observe(tenantId, envId);
  nic(fake, "vm-web1").set();
  const nsg = fake.resources.get(data.managedNsgId);
  if (!nsg) throw Error("Missing NSG");
  const rules = nsg.properties.securityRules as unknown[];
  const deployedRules = [...rules];
  nsg.properties.securityRules = [
    ...rules,
    {
      name: "portal",
      properties: {
        priority: 4000,
        direction: "Inbound",
        access: "Allow",
        protocol: "*",
        sourceAddressPrefix: "*",
        destinationAddressPrefix: "*",
        sourcePortRange: "*",
        destinationPortRange: "*",
      },
    },
  ];
  nsg.etag = '"portal"';
  await poll(drift, fake, nicId("vm-web1"), data.managedNsgId);
  expect((await drifts()).map((d) => d.kind)).toEqual(["nic", "nsg"]);
  const cookies = await session(randomUUID());
  let current = await report(cookies);
  const member = await overwrite(cookies, finding(current, nicId("vm-web1")));
  expect(member.statusCode).toBe(409);
  expect(member.json()).toEqual({ reason: "vnetNsgBusy" });
  const policy = await overwrite(
    cookies,
    finding(current, data.managedNsgId.toLowerCase()),
  );
  expect(policy.statusCode).toBe(409);
  expect(policy.json()).toEqual({ reason: "vnetMemberBusy" });

  // The NSG is back; a pending write of an unfinished Deployment still locks.
  nsg.properties.securityRules = deployedRules;
  nsg.etag = '"restored"';
  await poll(drift, fake, data.managedNsgId);
  expect((await drifts()).map((d) => d.kind)).toEqual(["nic"]);
  await sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,target,engine_value,previous_value,dependencies,scopes)
    select environment_id,version,'pending/nsg',1000,resource_id,kind,target,engine_value,previous_value,'[]',scopes from arm_resource_write
    where environment_id=${envId} and lower(resource_id)=${data.managedNsgId.toLowerCase()} limit 1`.execute(
    db,
  );
  current = await report(cookies);
  const held = await overwrite(cookies, finding(current, nicId("vm-web1")));
  expect(held.statusCode).toBe(409);
  expect(held.json()).toEqual({ reason: "vnetNsgBusy" });
  await sql`delete from arm_resource_write where id='pending/nsg'`.execute(db);
  expect(
    (await overwrite(cookies, finding(current, nicId("vm-web1")))).statusCode,
  ).toBe(202);
}, 60000);

it("lets the editor overwrite the membership Drift that failed a Deployment at Stage 2, and runs the Retry only after the Overwrite", async () => {
  const { fake, jobs, drift, sent } = await estate();
  await publish(1, v1);
  await deploy(jobs, 1, "deployed");
  await drift.observe(tenantId, envId);
  // vm-web2 moved from batch (SQL) to admins (RDP) in the portal.
  nic(fake, "vm-web2").set(asgId("admins"));
  await publish(
    2,
    version(
      [object("admins", ["vm-web1", "vm-web2"]), object("batch", ["vm-web2"])],
      [
        rule("rdp", 101, asgId("admins"), 3389),
        rule("sql", 102, asgId("batch"), 1433),
      ],
    ),
  );
  await deploy(jobs, 2, "failed");
  expect(await job()).toMatchObject({ error: "Drift: " + nicId("vm-web2") });
  const unsent = async () =>
    (
      await sql<{
        resource: string;
        status: string;
        started: Date | null;
      }>`select lower(resource_id) resource,status,retry_started_at started from arm_resource_write
        where environment_id=${envId} and version=2 and id not like 'overwrite/%' and kind='updateNic'`.execute(
        db,
      )
    ).rows;
  expect(await unsent()).toEqual([
    { resource: nicId("vm-web2"), status: "pending", started: null },
  ]);
  await poll(drift, fake, nicId("vm-web2"));
  expect((await drifts()).map((d) => [d.kind, d.resource_id])).toContainEqual([
    "nic",
    nicId("vm-web2"),
  ]);

  const editor = randomUUID(),
    cookies = await session(editor, false);
  await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by) values(${tenantId},${"zone:" + zone.id},'user',${editor},'editor','test')`.execute(
    db,
  );
  const response = await overwrite(
    cookies,
    finding(await report(cookies), nicId("vm-web2")),
  );
  expect(response.statusCode, response.body).toBe(202);
  // The Retry is queued before the Overwrite is dispatched.
  const retry = await app.inject({
    method: "POST",
    url: "/api/deployments/" + envId + "/2/retry",
    headers: { origin },
    cookies: await session(randomUUID()),
  });
  expect(retry.statusCode, retry.body).toBe(202);

  sent.length = 0;
  await deploy(jobs, 2, "deployed");
  // The Overwrite leaves admins, joins batch after the Settle time, and only
  // then the Retry writes vm-web2 into admins as Version 2 asks.
  expect(sent.map((s) => [s.nic, [...s.asgs].sort()])).toEqual([
    [nicId("vm-web2"), [external]],
    [nicId("vm-web2"), [external, asgId("batch")].sort()],
    [nicId("vm-web2"), [external, asgId("admins"), asgId("batch")].sort()],
  ]);
  const steps = await overwriteWrites();
  expect(steps.map((s) => [s.resource, s.status])).toEqual([
    [nicId("vm-web2"), "confirmed"],
    [nicId("vm-web2"), "confirmed"],
  ]);
  const [written] = await unsent();
  const last = steps[1]?.succeeded;
  if (!written?.started || !last) throw Error("Missing writes");
  expect(written.status).toBe("confirmed");
  expect(written.started.getTime()).toBeGreaterThanOrEqual(last.getTime());
  expect(await drifts()).toEqual([]);
}, 60000);

it("keeps both member steps of an Overwrite requested after a confirmed Handover and shows the flows they open and close", async () => {
  const { fake, jobs, drift, sent } = await estate();
  await publish(1, v1);
  await deploy(jobs, 1, "deployed");
  await drift.observe(tenantId, envId);
  nic(fake, "vm-web1").set(asgId("batch"));
  await poll(drift, fake, nicId("vm-web1"));
  await sql`insert into recovery_handover(environment_id,previous_instance,previous_instances,new_instance,copied_through,confirmed_at)
    select ${envId},${randomUUID()},array[${randomUUID()}]::uuid[],id,1,now()-interval '1 second' from nsgfw_instance`.execute(
    db,
  );
  const cookies = await session(randomUUID());
  const item = finding(await report(cookies), nicId("vm-web1"));
  // vm-web1 gets RDP to data back and loses SQL.
  expect(item.flowPreview).toEqual(
    expect.arrayContaining([
      {
        opens: true,
        flow: expect.stringMatching(
          /^outbound Tcp 10\.0\.0\.4:\d+ → 10\.0\.1\.\d+:3389$/,
        ) as unknown,
      },
      {
        opens: false,
        flow: expect.stringMatching(
          /^outbound Tcp 10\.0\.0\.4:\d+ → 10\.0\.1\.\d+:1433$/,
        ) as unknown,
      },
    ]),
  );
  expect((await overwrite(cookies, item)).statusCode).toBe(202);
  sent.length = 0;
  await settleOverwrites(jobs);
  expect((await overwriteWrites()).map((w) => w.status)).toEqual([
    "confirmed",
    "confirmed",
  ]);
  expect(sent).toEqual([
    { nic: nicId("vm-web1"), asgs: [external] },
    { nic: nicId("vm-web1"), asgs: [external, asgId("admins")] },
  ]);
}, 60000);

it("keeps the identity and detection time of membership Drift when a Managed ASG appears in another VNet", async () => {
  const { fake, jobs, drift } = await estate();
  await publish(1, v1);
  await deploy(jobs, 1, "deployed");
  await drift.observe(tenantId, envId);
  nic(fake, "vm-web1").set();
  await poll(drift, fake, nicId("vm-web1"));
  const state = async () =>
    (
      await sql<{
        detected: string;
        managed: string[];
      }>`select detected_at::text detected,baseline->'managed' managed from resource_drift where kind='nic'`.execute(
        db,
      )
    ).rows;
  const [before] = await state();
  if (!before) throw Error("Missing Drift");
  const other =
    "/subscriptions/" +
    subscriptionId +
    "/resourcegroups/test/providers/microsoft.network/applicationsecuritygroups/asg-admins-spoke";
  const {
    rows: [instance],
  } = await sql<{ id: string }>`select id from nsgfw_instance`.execute(db);
  if (!instance) throw Error("Missing Instance");
  const tags = { "nsgfw-managed-by": instance.id };
  await sql`insert into deployed_member(environment_id,kind,resource_id,value,arm_state,confirmed_at)
    values(${envId},'asg',${other},${JSON.stringify({ id: other, environmentId: envId, vnetId: zone.vnetId + "-spoke", location: "eastus" })}::jsonb,
      ${JSON.stringify({ kind: "asg", location: "eastus", tags })}::jsonb,now())`.execute(
    db,
  );
  fake.resources.set(other, {
    id: other,
    location: "eastus",
    tags,
    properties: {},
  });
  await poll(drift, fake, nicId("vm-web1"));
  expect(await state()).toEqual([before]);
  expect(before.managed).not.toContain(other);
  expect(
    (
      await sql`select subject from audit_entry where action='resourceDrift' and result='detected'`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ subject: nicId("vm-web1") }]);
}, 60000);

it("holds a membership Overwrite while a worker without member Overwrites holds the lease, and fences such a worker out until it is done", async () => {
  const { fake, jobs, drift } = await estate();
  await publish(1, v1);
  await deploy(jobs, 1, "deployed");
  await drift.observe(tenantId, envId);
  nic(fake, "vm-web1").set();
  await poll(drift, fake, nicId("vm-web1"));
  // A 042 worker claims with its member-step marker but without the 047 one.
  const claim = () =>
    db.transaction().execute(async (trx) => {
      await sql`select set_config('nsgfw.managed_asg_planner','042',true),set_config('nsgfw.inventory_worker','037',true),
        set_config('nsgfw.peer_worker','1',true),set_config('nsgfw.recovery_worker','027',true),set_config('nsgfw.handover_worker','031',true),
        set_config('nsgfw.arm_write_order','020',true),set_config('nsgfw.arm_regional_worker','022a',true)`.execute(
        trx,
      );
      return sql`insert into arm_environment_lease(environment_id,owner,expires_at) values(${envId},${randomUUID()},now()+interval '1 minute')
        on conflict(environment_id) do update set owner=excluded.owner,expires_at=excluded.expires_at
        where arm_environment_lease.owner is null or arm_environment_lease.expires_at<=clock_timestamp() returning owner`.execute(
        trx,
      );
    });
  const release = () =>
    sql`update arm_environment_lease set owner=null where environment_id=${envId}`.execute(
      db,
    );
  expect((await claim()).rows).toHaveLength(1);
  const cookies = await session(randomUUID());
  const item = finding(await report(cookies), nicId("vm-web1"));
  const held = await overwrite(cookies, item);
  expect(held.statusCode).toBe(409);
  expect(held.json()).toEqual({ reason: "workerUpgrade" });
  await release();
  expect((await overwrite(cookies, item)).statusCode).toBe(202);
  expect((await claim()).rows).toHaveLength(0);
  await expect
    .poll(
      async () => {
        await jobs.deploy(tenantId, envId);
        return drifts();
      },
      { timeout: 25000, interval: 100 },
    )
    .toEqual([]);
  expect((await claim()).rows).toHaveLength(1);
  await release();
}, 60000);

it("overwrites a Managed ASG that only some IPv4 IP configurations still hold", async () => {
  const { fake, jobs, drift, configs } = await estate();
  const live = () => {
    const resource = fake.resources.get(nicId("vm-web1"));
    if (!resource) throw Error("Missing network interface");
    return resource;
  };
  type Config = {
    name: string;
    properties: { applicationSecurityGroups: { id: string }[] };
  };
  (live().properties.ipConfigurations as unknown[]).push({
    name: "secondary",
    properties: {
      privateIPAddress: "10.0.0.14",
      privateIPAddressVersion: "IPv4",
      subnet: { id: zone.subnetId },
      applicationSecurityGroups: [{ id: external }],
    },
  });
  await publish(1, v1);
  await deploy(jobs, 1, "deployed");
  await drift.observe(tenantId, envId);
  // The Deployment wrote admins on both; the portal takes it off one.
  const web1 = live();
  const secondary = (web1.properties.ipConfigurations as Config[])[1];
  if (!secondary) throw Error("Missing IP configuration");
  expect(
    secondary.properties.applicationSecurityGroups.map((a) =>
      a.id.toLowerCase(),
    ),
  ).toEqual([external, asgId("admins")]);
  secondary.properties.applicationSecurityGroups = [{ id: external }];
  web1.etag = '"partial"';
  await poll(drift, fake, nicId("vm-web1"));
  expect(await drifts()).toEqual([
    {
      kind: "nic",
      resource_id: nicId("vm-web1"),
      differences: [
        { field: asgField("admins"), deployed: "true", azure: '"partial"' },
      ],
    },
  ]);
  const cookies = await session(randomUUID());
  expect(
    (await overwrite(cookies, finding(await report(cookies), nicId("vm-web1"))))
      .statusCode,
  ).toBe(202);
  configs.length = 0;
  await expect
    .poll(
      async () => {
        await jobs.deploy(tenantId, envId);
        return drifts();
      },
      { timeout: 25000, interval: 100 },
    )
    .toEqual([]);
  expect(configs).toEqual([
    {
      nic: nicId("vm-web1"),
      configs: {
        primary: [external, asgId("admins")],
        secondary: [external, asgId("admins")],
      },
    },
  ]);
}, 60000);

it("turns a deleted network interface that the newest Version no longer pins into a tombstone without Drift, so the Deployment goes on", async () => {
  const { fake, jobs, drift } = await estate();
  await publish(1, v1);
  await deploy(jobs, 1, "deployed");
  await drift.observe(tenantId, envId);
  // vm-web2 is gone; Version 2 puts vm-app1 into batch instead.
  fake.resources.delete(nicId("vm-web2"));
  await publish(
    2,
    version(
      [object("admins", ["vm-web1"]), object("batch", ["vm-app1"])],
      [
        rule("rdp", 101, asgId("admins"), 3389),
        rule("sql", 102, asgId("batch"), 1433),
      ],
    ),
  );
  await poll(drift, fake, nicId("vm-web2"));
  expect(await drifts()).toEqual([]);
  expect(
    (
      await sql`select value->'asgs' asgs,arm_state->'asgs' state from deployed_member where kind='nic' and lower(resource_id)=${nicId("vm-web2")}`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ asgs: [], state: [] }]);
  await deploy(jobs, 2, "deployed");
}, 60000);

it("shows a deleted network interface that the newest Version still pins as informative Drift that locks no other Overwrite", async () => {
  const { fake, jobs, drift, sent } = await estate();
  await publish(1, v1);
  await deploy(jobs, 1, "deployed");
  await drift.observe(tenantId, envId);
  fake.resources.delete(nicId("vm-web2"));
  nic(fake, "vm-web1").set();
  await poll(drift, fake, nicId("vm-web1"), nicId("vm-web2"));
  const cookies = await session(randomUUID());
  const current = await report(cookies);
  expect(finding(current, nicId("vm-web2"))).toMatchObject({
    deleted: true,
    canResolve: false,
    differences: [{ field: "resource", deployed: "true", azure: "false" }],
  });
  const item = finding(current, nicId("vm-web1"));
  expect(item.overwrites).toEqual([nicId("vm-web1")]);
  expect((await overwrite(cookies, item)).statusCode).toBe(202);
  sent.length = 0;
  await settleOverwrites(jobs);
  expect(sent).toEqual([
    { nic: nicId("vm-web1"), asgs: [external, asgId("admins")] },
  ]);
  expect((await drifts()).map((d) => d.resource_id)).toEqual([
    nicId("vm-web2"),
  ]);
}, 60000);

it("drops the Drift of a Managed ASG that a Deployment deleted, so it locks no NSG Overwrite in the VNet", async () => {
  const { fake, jobs, drift } = await estate();
  await publish(1, v1);
  await deploy(jobs, 1, "deployed");
  await drift.observe(tenantId, envId);
  // Someone takes the marker off batch and puts it back before the next poll.
  const batch = fake.resources.get(asgId("batch"));
  const tags = batch?.tags;
  if (!batch || !tags) throw Error("Missing Managed ASG");
  const marker = tags["nsgfw-managed-by"];
  delete tags["nsgfw-managed-by"];
  batch.etag = '"portal"';
  await poll(drift, fake, asgId("batch"));
  expect((await drifts()).map((d) => [d.kind, d.resource_id])).toEqual([
    ["asg", asgId("batch")],
  ]);
  tags["nsgfw-managed-by"] = marker;
  batch.etag = '"restored"';
  // Version 2 drops batch; its Deployment deletes the ASG.
  await publish(
    2,
    version(
      [object("admins", ["vm-web1"])],
      [rule("rdp", 101, asgId("admins"), 3389)],
    ),
  );
  await deploy(jobs, 2, "deployed");
  expect(fake.resources.has(asgId("batch"))).toBe(false);
  await poll(drift, fake);
  expect(await drifts()).toEqual([]);
  // An NSG Overwrite in the VNet is not held by the gone ASG.
  const nsg = fake.resources.get(data.managedNsgId);
  if (!nsg) throw Error("Missing NSG");
  nsg.properties.securityRules = [
    ...(nsg.properties.securityRules as unknown[]),
    {
      name: "portal",
      properties: {
        priority: 4000,
        direction: "Inbound",
        access: "Allow",
        protocol: "*",
        sourceAddressPrefix: "*",
        destinationAddressPrefix: "*",
        sourcePortRange: "*",
        destinationPortRange: "*",
      },
    },
  ];
  nsg.etag = '"portal"';
  await poll(drift, fake, data.managedNsgId);
  const cookies = await session(randomUUID());
  const response = await overwrite(
    cookies,
    finding(await report(cookies), data.managedNsgId.toLowerCase()),
  );
  expect(response.statusCode, response.body).toBe(202);
}, 60000);

it("decides the membership Drift of a network interface that moved to another Zone by the address the newest Version pins", async () => {
  const { fake, jobs, drift } = await estate();
  await publish(1, v1);
  await deploy(jobs, 1, "deployed");
  await drift.observe(tenantId, envId);
  // vm-web1 moved to the data subnet; Version 2 pins its new address and
  // keeps its membership, so no Deployment writes the network interface.
  const moved = "10.0.1.10";
  const web1 = fake.resources.get(nicId("vm-web1"));
  const config = (
    web1?.properties.ipConfigurations as
      { properties: Record<string, unknown> }[] | undefined
  )?.[0];
  if (!web1 || !config) throw Error("Missing network interface");
  config.properties.privateIPAddress = moved;
  config.properties.subnet = { id: data.subnetId };
  web1.etag = '"moved"';
  const admins = object("admins", ["vm-web1"]);
  await publish(
    2,
    version(
      [
        {
          ...admins,
          workloads: admins.workloads.map((w) => ({
            ...w,
            addresses: [{ subnetId: data.subnetId, address: moved }],
          })),
        },
        object("batch", ["vm-web2"]),
      ],
      [
        rule("rdp", 101, asgId("admins"), 3389),
        rule("sql", 102, asgId("batch"), 1433),
      ],
    ),
  );
  await deploy(jobs, 2, "deployed");
  // Someone takes vm-web1 out of admins in the portal.
  nic(fake, "vm-web1").set();
  await poll(drift, fake, nicId("vm-web1"));
  const admin = await session(randomUUID());
  expect(finding(await report(admin), nicId("vm-web1")).zones).toEqual([
    data.name,
  ]);
  // Only an editor of the Zone that holds vm-web1 now may overwrite it.
  const editor = async (zoneId: string) => {
    const id = randomUUID();
    await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by) values(${tenantId},${"zone:" + zoneId},'user',${id},'editor','test')`.execute(
      db,
    );
    return session(id, false);
  };
  const outsider = await editor(zone.id);
  const owner = await editor(data.id);
  const item = finding(await report(admin), nicId("vm-web1"));
  expect((await overwrite(outsider, item)).statusCode).toBe(404);
  expect((await overwrite(owner, item)).statusCode).toBe(202);
}, 60000);

it("finds a Managed ASG on the IPv6 IP configuration of a network interface through the inventory and takes it off again", async () => {
  const { fake, jobs, drift, configs } = await estate();
  await publish(1, v1);
  await deploy(jobs, 1, "deployed");
  await drift.observe(tenantId, envId);
  const app1 = fake.resources.get(nicId("vm-app1"));
  if (!app1) throw Error("Missing network interface");
  (app1.properties.ipConfigurations as unknown[]).push({
    name: "v6",
    properties: {
      privateIPAddress: "fd00::6",
      privateIPAddressVersion: "IPv6",
      subnet: { id: zone.subnetId },
      applicationSecurityGroups: [{ id: asgId("admins") }],
    },
  });
  app1.etag = '"ipv6"';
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
        members: [member("vm-web1")],
        ipv6OnlyMemberIds: [nicId("vm-app1")],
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
        { field: ipv6Field("admins"), deployed: "false", azure: "true" },
      ],
    },
  ]);
  const cookies = await session(randomUUID());
  expect(
    (await overwrite(cookies, finding(await report(cookies), nicId("vm-app1"))))
      .statusCode,
  ).toBe(202);
  configs.length = 0;
  await expect
    .poll(
      async () => {
        await jobs.deploy(tenantId, envId);
        return drifts();
      },
      { timeout: 25000, interval: 100 },
    )
    .toEqual([]);
  // One closing write: the IPv4 membership stays, IPv6 loses admins.
  expect(configs).toEqual([
    { nic: nicId("vm-app1"), configs: { primary: [external], v6: [] } },
  ]);
}, 60000);

const legacy = asgId("legacy");
const listed = (name: string) => ({
  id: nicId(name),
  addresses: [{ subnetId: zone.subnetId, address: ips[name] ?? "" }],
});
async function instanceId() {
  const {
    rows: [instance],
  } = await sql<{ id: string }>`select id from nsgfw_instance`.execute(db);
  if (!instance) throw Error("Missing Instance");
  return instance.id;
}
/** An inventory read of the estate that lists the Managed ASGs admins and
 * batch with the marker of this Instance, and the given other ASGs. */
async function estateNetwork(
  ...others: ObservedExternalAsg[]
): Promise<NetworkObservation> {
  const owner = await instanceId();
  return {
    workloadCatalogComplete: true,
    externalAsgs: [
      {
        id: asgId("admins"),
        owner,
        members: [listed("vm-web1")],
        ipv6OnlyMemberIds: [],
      },
      {
        id: asgId("batch"),
        owner,
        members: [listed("vm-web2")],
        ipv6OnlyMemberIds: [],
      },
      ...others,
    ],
    dualStackAsgMembers: {},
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
}
const adoptedLegacy = object("legacy", ["vm-web1"]);
/** Version 2 adopts legacy in place, and SSH reaches data through it. */
const v2Legacy = version(
  [
    object("admins", ["vm-web1"]),
    object("batch", ["vm-web2"]),
    {
      ...adoptedLegacy,
      workloads: adoptedLegacy.workloads.map((w) => ({
        ...w,
        adoptedInPlace: true as const,
      })),
    },
  ],
  [
    rule("rdp", 101, asgId("admins"), 3389),
    rule("sql", 102, asgId("batch"), 1433),
    rule("ssh", 103, legacy, 22),
  ],
);
/** Version 2 adopts the ASG legacy, which holds vm-web1 in Azure, in place.
 * Before the first Deployment writes the marker, another Instance tags it,
 * or someone takes vm-web1 out of it and deletes it. That Deployment fails
 * and the ASG stays adopted without a marker. */
async function adoptBeforeMarker(
  { fake, jobs, drift }: Estate,
  change: "tagged" | "deleted",
) {
  await publish(1, v1);
  await deploy(jobs, 1, "deployed");
  await drift.observe(tenantId, envId);
  nic(fake, "vm-web1").set(asgId("admins"), legacy);
  await saveNetworkRead(
    db,
    envId,
    1,
    await estateNetwork({
      id: legacy,
      members: [listed("vm-web1")],
      ipv6OnlyMemberIds: [],
    }),
  );
  const owner = randomUUID();
  if (change === "tagged")
    fake.resources.set(legacy, {
      id: legacy,
      etag: '"legacy"',
      location: "eastus",
      tags: { team: "legacy", "nsgfw-managed-by": owner },
      properties: { provisioningState: "Succeeded" },
    });
  else nic(fake, "vm-web1").set(asgId("admins"));
  await publish(2, v2Legacy);
  await deploy(jobs, 2, "failed");
  expect(
    (
      await sql<{
        tags: unknown;
      }>`select arm_state->'tags' tags from deployed_member where kind='asg' and lower(resource_id)=${legacy}`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ tags: { "nsgfw-managed-by": null } }]);
  return owner;
}
const adoptTaggedElsewhere = (e: Estate) => adoptBeforeMarker(e, "tagged");

it("offers no Overwrite for an ASG adopted in place that someone tagged before nsgfw marked it, and refuses one sent anyway", async () => {
  const e = await estate();
  const owner = await adoptTaggedElsewhere(e);
  await poll(e.drift, e.fake, legacy);
  expect((await drifts()).filter((d) => d.kind === "asg")).toEqual([
    {
      kind: "asg",
      resource_id: legacy,
      differences: [
        {
          field: "tags/nsgfw-managed-by",
          deployed: "null",
          azure: JSON.stringify(owner),
        },
      ],
    },
  ]);
  const cookies = await session(randomUUID());
  const item = finding(await report(cookies), legacy);
  // Taking the ASG over needs a Handover (ADR 0006).
  expect(item).toMatchObject({ canResolve: false, handover: true });
  const response = await overwrite(cookies, item);
  expect(response.statusCode, response.body).toBe(409);
  await e.jobs.deploy(tenantId, envId);
  expect(
    (
      await sql`select result from audit_entry where action='overwriteDrift'`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ result: "HTTP 409" }]);
  expect(
    (
      await sql`select id from arm_resource_write where kind='createAsg'
        and jsonb_typeof(target->'tags'->'nsgfw-managed-by') is distinct from 'string'`.execute(
        db,
      )
    ).rows,
  ).toEqual([]);
  expect(e.fake.resources.get(legacy)?.tags).toEqual({
    team: "legacy",
    "nsgfw-managed-by": owner,
  });
}, 60000);

it("restores the membership of a network interface in an ASG adopted in place without joining that ASG again", async () => {
  const e = await estate();
  await adoptTaggedElsewhere(e);
  // In the portal vm-web1 leaves admins and stays in legacy.
  nic(e.fake, "vm-web1").set(legacy);
  await poll(e.drift, e.fake, nicId("vm-web1"));
  expect((await drifts()).filter((d) => d.kind === "nic")).toEqual([
    {
      kind: "nic",
      resource_id: nicId("vm-web1"),
      differences: [
        { field: asgField("admins"), deployed: "true", azure: "false" },
      ],
    },
  ]);
  const cookies = await session(randomUUID());
  const item = finding(await report(cookies), nicId("vm-web1"));
  // Only the join of admins opens a flow (RDP); SSH through legacy is open.
  expect(item.flowPreview?.length).toBeGreaterThan(0);
  expect(item.flowPreview?.filter((f) => !f.flow.endsWith(":3389"))).toEqual(
    [],
  );
  const response = await overwrite(cookies, item);
  expect(response.statusCode, response.body).toBe(202);
  e.sent.length = 0;
  await settleOverwrites(e.jobs);
  expect(
    (
      await sql<{
        status: string;
        before: string[];
        after: string[];
      }>`select status,member_baseline->'asgs' before,target->'asgs' after from arm_resource_write where id like 'overwrite/%' order by position`.execute(
        db,
      )
    ).rows,
  ).toEqual([
    {
      status: "confirmed",
      before: [legacy],
      after: [asgId("admins"), legacy],
    },
  ]);
  expect(e.sent).toEqual([
    { nic: nicId("vm-web1"), asgs: [external, asgId("admins"), legacy] },
  ]);
  expect((await drifts()).filter((d) => d.kind === "nic")).toEqual([]);
}, 60000);

const deployedRows = async () =>
  (
    await sql<{
      kind: string;
      id: string;
      asgs: string[] | null;
      managed: string[] | null;
      tags: Record<string, unknown> | null;
    }>`select kind,lower(resource_id) id,value->'asgs' asgs,arm_state->'managed' managed,arm_state->'tags' tags
      from deployed_member where environment_id=${envId} order by kind,lower(resource_id)`.execute(
      db,
    )
  ).rows;
/** ARM GETs that answer legacy as given and every other resource with 200. */
function legacyEvidence(answer: ArmAnswer) {
  const arm = armStatusFixture({ [legacy]: answer });
  return {
    gets: arm.gets,
    probe: (ids: string[]) =>
      armMemberEvidence(
        azureRead(fakeCredential, sharedReadBudget(db), arm.transport),
        ids,
      ),
  };
}
const marker = async (id: string) =>
  (await deployedRows()).find((r) => r.kind === "asg" && r.id === id)?.tags?.[
    "nsgfw-managed-by"
  ];

/** Someone adds a rule to the Zone's NSG in the portal. Returns the undo. */
function portalRule(fake: Estate["fake"]) {
  const nsg = fake.resources.get(zone.managedNsgId);
  if (!nsg) throw Error("Missing NSG");
  const deployed = nsg.properties.securityRules as unknown[];
  nsg.properties.securityRules = [
    ...deployed,
    {
      name: "portal",
      properties: {
        priority: 4000,
        direction: "Inbound",
        access: "Allow",
        protocol: "*",
        sourceAddressPrefix: "*",
        destinationAddressPrefix: "*",
        sourcePortRange: "*",
        destinationPortRange: "*",
      },
    },
  ];
  nsg.etag = '"portal"';
  return () => {
    nsg.properties.securityRules = deployed;
    nsg.etag = '"restored"';
  };
}

/** A scale set puts legacy into its model after the review of Version 2, and
 * an inventory read records its interface before that Version deploys. */
async function scaleSetInAdoptedAsg({ fake, jobs, drift }: Estate) {
  await publish(1, v1);
  await deploy(jobs, 1, "deployed");
  await drift.observe(tenantId, envId);
  nic(fake, "vm-web1").set(asgId("admins"), legacy);
  scaleSetInterface(fake, legacy);
  fake.resources.set(legacy, {
    id: legacy,
    etag: '"legacy"',
    location: "eastus",
    tags: { team: "legacy" },
    properties: { provisioningState: "Succeeded" },
  });
  await saveNetworkRead(
    db,
    envId,
    1,
    await estateNetwork({
      id: legacy,
      members: [
        listed("vm-web1"),
        {
          id: scaleSetNic,
          addresses: [{ subnetId: zone.subnetId, address: "10.0.0.9" }],
        },
      ],
      ipv6OnlyMemberIds: [],
    }),
  );
  await publish(2, v2Legacy);
}
/** Version 2 reached Azure although the scale-set interface is in legacy,
 * nothing was written to it, and it stays Drift without an Overwrite until
 * the owner takes the ASG out of the scale set model. */
async function expectScaleSetDrift({ fake, jobs, drift, sent }: Estate) {
  const instance = await instanceId();
  expect(fake.resources.get(legacy)?.tags?.["nsgfw-managed-by"]).toBe(instance);
  const rules = fake.resources.get(data.managedNsgId)?.properties
    .securityRules as { name: string }[];
  expect(rules.map((r) => r.name)).toContain("ssh");
  expect(sent.filter((w) => w.nic === scaleSetNic)).toEqual([]);
  const inventoryOf = (...pool: string[]) => {
    inventoryRows(
      fake,
      {
        [asgId("admins")]: instance,
        [asgId("batch")]: instance,
        [legacy]: instance,
      },
      {
        [nicId("vm-web1")]: [asgId("admins"), legacy],
        [nicId("vm-web2")]: [asgId("batch")],
        [nicId("vm-app1")]: [external],
        [scaleSetNic]: pool,
      },
    );
  };
  inventoryOf(legacy);
  await poll(drift, fake, scaleSetNic);
  const cookies = await session(randomUUID());
  const member = finding(await report(cookies), scaleSetNic);
  expect(member).toMatchObject({
    canResolve: false,
    scaleSet: true,
    differences: [
      { field: asgField("legacy"), deployed: "false", azure: "true" },
    ],
  });
  expect(member).not.toHaveProperty("overwrites");
  expect((await overwrite(cookies, member)).statusCode).toBe(409);
  // It holds no NSG Overwrite in the VNet either.
  portalRule(fake);
  await poll(drift, fake, zone.managedNsgId);
  const nsg = finding(await report(cookies), zone.managedNsgId.toLowerCase());
  expect((await overwrite(cookies, nsg)).statusCode).toBe(202);
  await settleOverwrites(jobs);
  scaleSetInterface(fake);
  inventoryOf();
  await poll(drift, fake, scaleSetNic);
  expect(await drifts()).toEqual([]);
}

it("deploys a Version that adopts an ASG in place although a scale set joined it meanwhile, and never writes its interface", async () => {
  const e = await estate();
  await scaleSetInAdoptedAsg(e);
  await deploy(e.jobs, 2, "deployed");
  expect(
    (
      await sql`select id from arm_resource_write where lower(resource_id)=${scaleSetNic}`.execute(
        db,
      )
    ).rows,
  ).toEqual([]);
  expect((await deployedRows()).map((r) => r.id)).not.toContain(scaleSetNic);
  await expectScaleSetDrift(e);
}, 90000);

it.each([
  ["running", "without a Retry"],
  ["failed", "on Retry"],
] as const)(
  "plans a %s Deployment again %s that an earlier release stopped at a scale-set interface it had counted as Deployed",
  async (status) => {
    const e = await estate();
    await scaleSetInAdoptedAsg(e);
    // An earlier release seeded the interface and planned a write that takes it
    // out of legacy. The writer refused it until the retry limit, and the NSG
    // write behind it was never sent.
    const pool = (asgs: string[]) => ({
      nicId: scaleSetNic,
      environmentId: envId,
      vnetId: zone.vnetId.toLowerCase(),
      ips: ["10.0.0.9"],
      asgs,
      region: "eastus",
    });
    const state = (asgs: string[]) => ({
      kind: "nic",
      asgs,
      managed: [legacy],
    });
    await sql`insert into deployed_member(environment_id,kind,resource_id,value,arm_state,confirmed_at) values
    (${envId},'asg',${legacy},${JSON.stringify({ id: legacy, environmentId: envId, vnetId: zone.vnetId.toLowerCase(), location: "eastus" })}::jsonb,
      ${JSON.stringify({ kind: "asg", location: "eastus", tags: { "nsgfw-managed-by": null } })}::jsonb,null),
    (${envId},'nic',${scaleSetNic},${JSON.stringify(pool([legacy]))}::jsonb,${JSON.stringify(state([legacy]))}::jsonb,clock_timestamp())`.execute(
      db,
    );
    await sql`update deployed_member set value=jsonb_set(value,'{asgs}',${JSON.stringify([asgId("admins"), legacy])}::jsonb),
    arm_state=arm_state||${JSON.stringify({ asgs: [asgId("admins"), legacy], managed: [asgId("admins"), asgId("batch"), legacy] })}::jsonb
    where kind='nic' and lower(resource_id)=${nicId("vm-web1")}`.execute(db);
    const taken = "nic1:" + scaleSetNic;
    await sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,target,engine_value,previous_value,member_baseline,dependencies,scopes,region,status,attempts,error,retry_started_at) values
    (${envId},2,${taken},0,${scaleSetNic},'updateNic',${JSON.stringify(state([]))}::jsonb,${JSON.stringify(pool([]))}::jsonb,${JSON.stringify(pool([legacy]))}::jsonb,
      ${JSON.stringify(state([legacy]))}::jsonb,'[]',${JSON.stringify(["environment:" + envId])}::jsonb,'eastus',${status === "failed" ? "failed" : "pending"},12,'ARM request unavailable.',now()-interval '31 minutes'),
    (${envId},2,${"nsg:" + data.managedNsgId.toLowerCase()},1,${data.managedNsgId},'updateNsg',null,null,null,null,
      ${JSON.stringify([{ id: taken, wait: "settle", crossings: [], seconds: 1 }])}::jsonb,'[]','eastus','pending',0,null,null)`.execute(
      db,
    );
    await sql`update arm_deployment set status=${status},plan_version=2,
    write_order_recorded=true,member_steps_planned=true,prechecked=true where environment_id=${envId} and version=2`.execute(
      db,
    );
    if (status === "failed") {
      const cookies = await session(randomUUID());
      const retry = await app.inject({
        method: "POST",
        url: "/api/deployments/" + envId + "/2/retry",
        headers: { origin },
        cookies,
      });
      expect(retry.statusCode, retry.body).toBe(202);
    }
    await deploy(e.jobs, 2, "deployed");
    expect(
      (
        await sql`select id,status from arm_resource_write where lower(resource_id)=${scaleSetNic}`.execute(
          db,
        )
      ).rows,
    ).toEqual([{ id: taken, status: "superseded" }]);
    await expectScaleSetDrift(e);
  },
  90000,
);

it("fails a membership Overwrite write to a scale-set interface at once instead of retrying it", async () => {
  const e = await estate();
  await publish(1, v1);
  await deploy(e.jobs, 1, "deployed");
  scaleSetInterface(e.fake);
  const id = randomUUID();
  const state = (asgs: string[]) =>
    JSON.stringify({ kind: "nic", asgs, managed: [asgId("admins")] });
  await sql`insert into drift_overwrite(id,environment_id,version,resource_id,baseline,differences,scopes,actor_name,automatic,consumed)
    values(${id},${envId},1,${scaleSetNic},${state([asgId("admins")])}::jsonb,'[]','[]','Editor',false,true)`.execute(
    db,
  );
  await sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,target,member_baseline,dependencies,scopes,region)
    values(${envId},1,${"overwrite/" + id},99,${scaleSetNic},'updateNic',${state([asgId("admins")])}::jsonb,${state([])}::jsonb,'[]','[]','eastus')`.execute(
    db,
  );
  await e.jobs.deploy(tenantId, envId);
  expect(
    (
      await sql`select status,error from arm_resource_write where id=${"overwrite/" + id}`.execute(
        db,
      )
    ).rows,
  ).toEqual([
    {
      status: "failed",
      error: "Not writable: interface of a scale set or AKS node pool.",
    },
  ]);
}, 60000);

it("drops the seeded rows of an ASG adopted in place that ARM proves deleted before nsgfw marked it, so a Retry creates it with the marker and joins its member", async () => {
  const e = await estate();
  await adoptBeforeMarker(e, "deleted");
  expect(await job()).toMatchObject({ version: 2, error: "Drift: " + legacy });
  const restore = portalRule(e.fake);
  await poll(e.drift, e.fake, legacy, zone.managedNsgId);
  const cookies = await session(randomUUID());
  const before = await report(cookies);
  expect(finding(before, legacy)).toMatchObject({
    canResolve: false,
    differences: [{ field: "resource", deployed: "true", azure: "false" }],
  });
  // The unsent write that marks legacy holds NSG Overwrites in its VNet.
  const held = await overwrite(
    cookies,
    finding(before, zone.managedNsgId.toLowerCase()),
  );
  expect(held.statusCode).toBe(409);
  expect(held.json()).toEqual({ reason: "vnetMemberBusy" });
  restore();
  await poll(e.drift, e.fake, zone.managedNsgId);
  // Resource Graph no longer lists legacy, and ARM answers ResourceNotFound.
  const arm = legacyEvidence(404);
  await saveNetworkRead(db, envId, 1, await estateNetwork(), arm.probe);
  expect(arm.gets).toEqual([legacy]);
  const rows = await deployedRows();
  expect(rows.filter((r) => r.id === legacy)).toEqual([]);
  const member = rows.find((r) => r.id === nicId("vm-web1"));
  expect(member?.asgs).toEqual([asgId("admins")]);
  expect(member?.managed).not.toContain(legacy);
  expect(
    (await report(cookies)).resources.map((r) => r.resourceId),
  ).not.toContain(legacy);

  const retry = await app.inject({
    method: "POST",
    url: "/api/deployments/" + envId + "/2/retry",
    headers: { origin },
    cookies,
  });
  expect(retry.statusCode, retry.body).toBe(202);
  e.sent.length = 0;
  await deploy(e.jobs, 2, "deployed");
  const instance = await instanceId();
  expect(e.fake.resources.get(legacy)?.tags?.["nsgfw-managed-by"]).toBe(
    instance,
  );
  expect(await marker(legacy)).toBe(instance);
  expect(e.sent).toEqual([
    { nic: nicId("vm-web1"), asgs: [external, asgId("admins"), legacy] },
  ]);
  // Nothing holds an NSG Overwrite in the VNet any longer.
  portalRule(e.fake);
  await poll(e.drift, e.fake, legacy, nicId("vm-web1"), zone.managedNsgId);
  expect((await drifts()).map((d) => d.kind)).toEqual(["nsg"]);
  const released = await overwrite(
    cookies,
    finding(await report(cookies), zone.managedNsgId.toLowerCase()),
  );
  expect(released.statusCode, released.body).toBe(202);
}, 90000);

it.each([
  ["Resource Graph omitted it", 200, false],
  ["ARM refused the read", 403, false],
  [
    "ARM answered another 404",
    { status: 404, code: "SubscriptionNotFound" },
    false,
  ],
  [
    "ARM answered that its resource group is gone",
    { status: 404, code: "ResourceGroupNotFound" },
    true,
  ],
] as const)(
  "drops the seeded rows of a deleted ASG adopted in place only with ARM proof, and the next Version creates it with the marker (%s)",
  async (_, answer, proven) => {
    const e = await estate();
    await adoptBeforeMarker(e, "deleted");
    const arm = legacyEvidence(answer);
    await saveNetworkRead(db, envId, 1, await estateNetwork(), arm.probe);
    expect(arm.gets).toEqual([legacy]);
    expect(await marker(legacy)).toBe(proven ? undefined : null);
    if (!proven) return;
    await publish(3, v2Legacy);
    await deploy(e.jobs, 3, "deployed");
    expect(await marker(legacy)).toBe(await instanceId());
    expect(
      (await deployedRows()).find((r) => r.id === nicId("vm-web1"))?.asgs,
    ).toEqual([asgId("admins"), legacy]);
  },
  90000,
);

it("keeps an ASG adopted in place that another Instance tagged, with its Handover hint, while the inventory lists it", async () => {
  const e = await estate();
  const owner = await adoptTaggedElsewhere(e);
  await poll(e.drift, e.fake, legacy);
  const arm = legacyEvidence(404);
  await saveNetworkRead(
    db,
    envId,
    1,
    await estateNetwork({
      id: legacy,
      owner,
      members: [listed("vm-web1")],
      ipv6OnlyMemberIds: [],
    }),
    arm.probe,
  );
  expect(arm.gets).toEqual([]);
  expect(await marker(legacy)).toBeNull();
  const cookies = await session(randomUUID());
  const item = finding(await report(cookies), legacy);
  expect(item).toMatchObject({ canResolve: false, handover: true });
  expect((await overwrite(cookies, item)).statusCode).toBe(409);
}, 60000);

it("pauses the membership Overwrite of a Managed ASG that an External ASG object of the Rule base also references, until one of them changes", async () => {
  const { fake, jobs, drift } = await estate();
  await publish(1, v1);
  await deploy(jobs, 1, "deployed");
  await drift.observe(tenantId, envId);
  const rules = [
    rule("rdp", 101, asgId("admins"), 3389),
    rule("sql", 102, asgId("batch"), 1433),
  ];
  const objects = [object("admins", ["vm-web1"]), object("batch", ["vm-web2"])];
  // A Rule base from before the check holds an External ASG object on admins.
  await publish(
    2,
    version(
      [
        ...objects,
        {
          kind: "externalAsg",
          id: "admins-external",
          name: "Admins external",
          asgId: asgId("admins"),
        },
      ],
      rules,
    ),
  );
  // vm-web2 joins admins in the portal.
  nic(fake, "vm-web2").set(asgId("batch"), asgId("admins"));
  await poll(drift, fake, nicId("vm-web2"));
  const cookies = await session(randomUUID());
  const item = finding(await report(cookies), nicId("vm-web2"));
  expect(item).toMatchObject({ canResolve: false, asgPair: true });
  const paused = await overwrite(cookies, item);
  expect(paused.statusCode, paused.body).toBe(409);
  expect(paused.json()).toEqual({ reason: "asgObjectPair" });

  // Neither Version writes anything, so Version 1 stays the Deployment.
  await publish(3, version(objects, rules));
  expect(await job()).toMatchObject({ version: 1, status: "deployed" });
  const resumed = finding(await report(cookies), nicId("vm-web2"));
  expect(resumed).toMatchObject({ canResolve: true });
  expect(resumed.asgPair).toBeUndefined();
  const response = await overwrite(cookies, resumed);
  expect(response.statusCode, response.body).toBe(202);
}, 60000);

it.each([
  ["legacy", false],
  ["legacy and admins", true],
] as const)(
  "drops the membership Drift of a network interface in an ASG adopted in place with the seeded rows once ARM proves the ASG deleted (vm-web1 left %s)",
  async (_, leftAdmins) => {
    const e = await estate();
    await adoptBeforeMarker(e, "deleted");
    if (leftAdmins) nic(e.fake, "vm-web1").set();
    await poll(e.drift, e.fake, nicId("vm-web1"));
    const fields = async () =>
      (await drifts())
        .filter((d) => d.kind === "nic")
        .map((d) => ({
          id: d.resource_id,
          fields: d.differences.map((f) => f.field).sort(),
        }));
    expect(await fields()).toEqual([
      {
        id: nicId("vm-web1"),
        fields: leftAdmins
          ? [asgField("admins"), asgField("legacy")]
          : [asgField("legacy")],
      },
    ]);
    const arm = legacyEvidence(404);
    await saveNetworkRead(db, envId, 1, await estateNetwork(), arm.probe);
    expect(await marker(legacy)).toBeUndefined();
    expect(await fields()).toEqual(
      leftAdmins
        ? [{ id: nicId("vm-web1"), fields: [asgField("admins")] }]
        : [],
    );
    // The Drift left is measured against the Deployed state without legacy.
    expect(
      (
        await sql<{
          current: boolean;
        }>`select ${memberDriftBaseline}=d.baseline current from resource_drift d where d.kind='nic'`.execute(
          db,
        )
      ).rows,
    ).toEqual(leftAdmins ? [{ current: true }] : []);
  },
  90000,
);

it.each(["inflight", "uncertain"])(
  "keeps the seeded rows of a deleted ASG adopted in place while a write on it is %s",
  async (status) => {
    const e = await estate();
    await adoptBeforeMarker(e, "deleted");
    await sql`update arm_resource_write set status=${status} where environment_id=${envId} and lower(resource_id)=${legacy}`.execute(
      db,
    );
    const arm = legacyEvidence(404);
    await saveNetworkRead(db, envId, 1, await estateNetwork(), arm.probe);
    expect(arm.gets).toEqual([legacy]);
    expect(await marker(legacy)).toBeNull();
  },
  90000,
);

it("fails the Retry with Drift and writes nothing when someone creates another ASG under the name of the dropped one", async () => {
  const e = await estate();
  await adoptBeforeMarker(e, "deleted");
  const arm = legacyEvidence(404);
  await saveNetworkRead(db, envId, 1, await estateNetwork(), arm.probe);
  expect(await marker(legacy)).toBeUndefined();
  const foreign = {
    id: legacy,
    etag: '"foreign"',
    location: "eastus",
    tags: { team: "other" },
    properties: { provisioningState: "Succeeded" },
  };
  e.fake.resources.set(legacy, foreign);
  const cookies = await session(randomUUID());
  const retry = await app.inject({
    method: "POST",
    url: "/api/deployments/" + envId + "/2/retry",
    headers: { origin },
    cookies,
  });
  expect(retry.statusCode, retry.body).toBe(202);
  e.sent.length = 0;
  await deploy(e.jobs, 2, "failed");
  expect(await job()).toMatchObject({ error: "Drift: " + legacy });
  expect(e.fake.resources.get(legacy)).toEqual(foreign);
  expect(e.sent.filter((s) => s.asgs.includes(legacy))).toEqual([]);
}, 90000);

it.each(["running", "waiting"])(
  "plans a %s Deployment again without a Retry once ARM proves the ASG adopted in place deleted, and creates it with the marker",
  async (status) => {
    const e = await estate();
    await adoptBeforeMarker(e, "deleted");
    await sql`update arm_deployment set status=${status},error=null where environment_id=${envId} and version=2`.execute(
      db,
    );
    const arm = legacyEvidence(404);
    await saveNetworkRead(db, envId, 1, await estateNetwork(), arm.probe);
    expect(await marker(legacy)).toBeUndefined();
    e.sent.length = 0;
    await deploy(e.jobs, 2, "deployed");
    const instance = await instanceId();
    expect(e.fake.resources.get(legacy)?.tags?.["nsgfw-managed-by"]).toBe(
      instance,
    );
    expect(await marker(legacy)).toBe(instance);
    expect(e.sent).toEqual([
      { nic: nicId("vm-web1"), asgs: [external, asgId("admins"), legacy] },
    ]);
  },
  90000,
);

it("reads no ARM evidence for a marked Managed ASG that the ASG listing lacks", async () => {
  const { jobs, drift } = await estate();
  await publish(1, v1);
  await deploy(jobs, 1, "deployed");
  await drift.observe(tenantId, envId);
  expect(await marker(asgId("admins"))).toBe(await instanceId());
  const network = await estateNetwork();
  network.externalAsgs = network.externalAsgs?.filter(
    (a) => a.id !== asgId("admins"),
  );
  const arm = legacyEvidence(404);
  await saveNetworkRead(db, envId, 1, network, arm.probe);
  expect(arm.gets).not.toContain(asgId("admins"));
  expect(await marker(asgId("admins"))).toBe(await instanceId());
}, 60000);

it("refuses to dispatch an accepted membership Overwrite once an External ASG object references its Managed ASG", async () => {
  const { fake, jobs, drift } = await estate();
  await publish(1, v1);
  await deploy(jobs, 1, "deployed");
  await drift.observe(tenantId, envId);
  const rules = [
    rule("rdp", 101, asgId("admins"), 3389),
    rule("sql", 102, asgId("batch"), 1433),
  ];
  const objects = [object("admins", ["vm-web1"]), object("batch", ["vm-web2"])];
  nic(fake, "vm-web2").set(asgId("batch"), asgId("admins"));
  await poll(drift, fake, nicId("vm-web2"));
  const cookies = await session(randomUUID());
  const accepted = await overwrite(
    cookies,
    finding(await report(cookies), nicId("vm-web2")),
  );
  expect(accepted.statusCode, accepted.body).toBe(202);
  // A replica from before the check publishes the pair.
  await publish(
    2,
    version(
      [
        ...objects,
        {
          kind: "externalAsg",
          id: "admins-external",
          name: "Admins external",
          asgId: asgId("admins"),
        },
      ],
      rules,
    ),
  );
  await expect
    .poll(
      async () => {
        await jobs.deploy(tenantId, envId);
        return (
          await sql`select reason,result from audit_entry where action='overwriteDrift' and kind='failed'`.execute(
            db,
          )
        ).rows;
      },
      { timeout: 25000, interval: 100 },
    )
    .toEqual([
      {
        reason:
          "An External ASG object references a Managed ASG of this Overwrite.",
        result: "superseded",
      },
    ]);
  expect(await overwriteWrites()).toEqual([]);
  expect(
    (await sql`select consumed from drift_overwrite`.execute(db)).rows,
  ).toEqual([{ consumed: true }]);
}, 60000);

/** The fixture subscription leaves the Environment, which keeps another one.
 * A destination is a second Environment that now holds the subscription. */
async function leaveSubscription(destination?: string) {
  const left = "/subscriptions/" + subscriptionId;
  if (destination) {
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
        name: "Destination",
        scope: JSON.stringify(old.scope),
        terraform_settings:
          old.terraform_settings &&
          JSON.stringify({ ...old.terraform_settings, name: "destination" }),
      })
      .execute();
    await sql`update environment_member set environment_id=${destination} where environment_id=${envId} and resource=${left}`.execute(
      db,
    );
  } else
    await sql`delete from environment_member where environment_id=${envId} and resource=${left}`.execute(
      db,
    );
  await sql`insert into environment_member(environment_id,resource) values(${envId},${"/subscriptions/" + randomUUID()})`.execute(
    db,
  );
  await sql`update environment set inventory='verified'`.execute(db);
}
/** Publish a Version that forgets or re-homes the given flagged Zones. The
 * pins of the Managed ASGs still name the old Environment, as an older
 * replica publishes them. */
async function resolveFlags(
  number: number,
  resolved: Zone[],
  remaining: Zone[],
  destination?: string,
  previous = number - 1,
) {
  const setId = randomUUID();
  const kept = [
    ...remaining,
    ...(destination
      ? resolved.map((z) => ({ ...z, environmentId: destination }))
      : []),
  ];
  const snapshot: TranslationSnapshot = {
    ...v1,
    base: { ...v1.base, zones: kept },
    nsgs: v1.nsgs.filter((n) => kept.some((z) => z.id === n.zoneId)),
  };
  await db.transaction().execute(async (trx) => {
    await publicationLock.execute(trx);
    await sql`insert into change_set(id,tenant_id,owner_id,base_version,revision) values(${setId},${tenantId},${actor.id},${previous},${resolved.length})`.execute(
      trx,
    );
    for (const [i, z] of resolved.entries())
      await sql`insert into zone_operation(set_id,revision,zone_id,author_tenant,author_id,verb,value,pins)
        values(${setId},${i + 1},${z.id},${tenantId},${actor.id},${destination ? "edit" : "remove"},
        ${JSON.stringify(destination ? { ...z, environmentId: destination } : z)}::jsonb,
        ${JSON.stringify({ resolution: { action: destination ? "rehome" : "forget", source: envId, ...(destination && { destination }) } })}::jsonb)`.execute(
        trx,
      );
    await publishVersion(
      trx,
      number,
      actor,
      { setId, revision: resolved.length, token: "test", description: "Flags" },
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
async function memberRows() {
  return (
    await sql<{
      environment: string;
      kind: string;
      owner: string;
    }>`select environment_id environment,kind,value->>'environmentId' owner from deployed_member order by kind,resource_id`.execute(
      db,
    )
  ).rows;
}
const membersOf = (environment: string) =>
  ["asg", "asg", "nic", "nic"].map((kind) => ({
    environment,
    kind,
    owner: environment,
  }));
async function reconcile(drift: Estate["drift"], environment: string) {
  await sql`update drift_check set polled_through=now(),reconciled_through=now()-interval '2 days'`.execute(
    db,
  );
  await drift.observe(tenantId, environment);
  return (
    await sql`select unavailable,reconciled_through>now()-interval '1 day' reconciled from drift_check where environment_id=${environment}`.execute(
      db,
    )
  ).rows;
}

it.each(["forget", "rehome"] as const)(
  "%s of the last flagged Zone of a VNet takes its Managed ASGs, memberships and their Drift out of the old Environment",
  async (action) => {
    const { fake, jobs, drift, sent } = await estate();
    await publish(1, v1);
    await deploy(jobs, 1, "deployed");
    await drift.observe(tenantId, envId);
    nic(fake, "vm-web2").set(asgId("batch"), asgId("admins"));
    await poll(drift, fake, nicId("vm-web2"));
    expect(await drifts()).toHaveLength(1);
    const destination = action === "rehome" ? randomUUID() : undefined;
    await leaveSubscription(destination);

    // The other Zone of the VNet is still flagged: its rows have to wait.
    await resolveFlags(2, [zone], [data]);
    expect(await memberRows()).toEqual(membersOf(envId));
    expect(await drifts()).toHaveLength(1);

    sent.length = 0;
    await resolveFlags(3, [data], [], destination);
    expect(await memberRows()).toEqual(
      destination ? membersOf(destination) : [],
    );
    const { rows: open } = await sql<{
      environment: string;
      owner: string;
    }>`select environment_id environment,member->>'environmentId' owner from resource_drift`.execute(
      db,
    );
    expect(open).toEqual(
      destination ? [{ environment: destination, owner: destination }] : [],
    );

    // The Commit queues the old Environment, which no longer writes there.
    await sql`insert into arm_deployment(environment_id,version) values(${envId},3) on conflict do nothing`.execute(
      db,
    );
    await deploy(jobs, 3, "deployed");
    expect(await reconcile(drift, envId)).toEqual([
      { unavailable: false, reconciled: true },
    ]);
    if (destination) {
      nic(fake, "vm-web2").set(asgId("batch"));
      expect(await reconcile(drift, destination)).toEqual([
        { unavailable: false, reconciled: true },
      ]);
      await jobs.deploy(tenantId, destination);
    }
    expect(sent).toEqual([]);
    expect(
      (
        await sql`select kind,resource_id from arm_resource_write where version>1 and kind in ('createAsg','deleteAsg','updateNic')`.execute(
          db,
        )
      ).rows,
    ).toEqual([]);

    // An installation that resolved its flags before migration 059.
    await sql`delete from deployed_member`.execute(db);
    for (const row of deployedMembers(envId))
      await sql`insert into deployed_member(environment_id,kind,resource_id,value,arm_state)
        values(${envId},${row.kind},${row.id},${JSON.stringify(row.value)}::jsonb,${JSON.stringify(row.state)}::jsonb)`.execute(
        db,
      );
    await db.transaction().execute((trx) => releaseLeftMembers(trx));
    expect(await memberRows()).toEqual(membersOf(destination ?? envId));
  },
  60000,
);
function deployedMembers(environmentId: string) {
  const vnetId = zone.vnetId.toLowerCase();
  return [
    ...["admins", "batch"].map((name) => ({
      kind: "asg",
      id: asgId(name),
      value: { id: asgId(name), environmentId, vnetId, location: "eastus" },
      state: { kind: "asg", location: "eastus", tags: {} },
    })),
    ...[
      ["vm-web1", "admins"],
      ["vm-web2", "batch"],
    ].map(([name = "", asg = ""]) => ({
      kind: "nic",
      id: nicId(name),
      value: {
        nicId: nicId(name),
        environmentId,
        vnetId,
        ips: [ips[name]],
        asgs: [asgId(asg)],
        region: "eastus",
      },
      state: { kind: "nic", asgs: [asgId(asg)], managed: [asgId(asg)] },
    })),
  ];
}

/** A copied database whose admin confirms the Handover of the Environment. */
async function copyAndHandOver(
  fake: Estate["fake"],
  beforeConfirm = () => Promise.resolve(),
) {
  const { previous, current, confirm } = await copyInstance();
  await beforeConfirm();
  expect(await confirm()).toMatchObject({ status: 204 });
  type Tagged = { id: string; etag: string; tags?: Record<string, string> };
  const tagged = () =>
    ([...fake.resources.values()] as Tagged[]).filter(
      (r) => r.tags?.["nsgfw-managed-by"],
    );
  await applyHandover(
    db,
    tenantId,
    envId,
    current,
    () => Promise.resolve(tagged() as unknown as Record<string, unknown>[]),
    {
      handover: async (id, before, after, gate) => {
        const resource = tagged().find((r) => r.id.toLowerCase() === id);
        expect(resource?.tags?.["nsgfw-managed-by"]).toBe(before);
        await gate(() => {
          if (resource) {
            resource.tags = { ...resource.tags, "nsgfw-managed-by": after };
            resource.etag = '"handover"';
          }
          return Promise.resolve(undefined as never);
        });
      },
    },
  );
  return {
    previous,
    current,
    ids: tagged().map((r) => r.id),
    owners: () => [
      ...new Set(tagged().map((r) => r.tags?.["nsgfw-managed-by"])),
    ],
  };
}

it("takes the marker of Managed ASGs over with a confirmed Handover, so they show no Drift and later Deployments succeed", async () => {
  const { fake, jobs, drift } = await estate();
  await publish(1, v1);
  await deploy(jobs, 1, "deployed");
  await drift.observe(tenantId, envId);
  const { previous, current, ids, owners } = await copyAndHandOver(fake);
  expect(ids).toContain(asgId("admins"));
  expect(owners()).toEqual([current]);
  await poll(drift, fake, ...ids);
  expect(await drifts()).toEqual([]);
  await publish(10002, v1, 1);
  await sql`insert into arm_deployment(environment_id,version) values(${envId},10002) on conflict do nothing`.execute(
    db,
  );
  await deploy(jobs, 10002, "deployed");

  // An installation that confirmed its Handover before migration 060. The
  // poll reported the ASGs, and someone deleted a member of one of them.
  await sql`update deployed_member set arm_state=jsonb_set(arm_state,'{tags,nsgfw-managed-by}',to_jsonb(${previous}::text)) where kind='asg'`.execute(
    db,
  );
  await poll(drift, fake, ...ids);
  expect((await drifts()).map((d) => d.differences)).toEqual(
    ["admins", "batch"].map(() => [
      {
        field: "tags/nsgfw-managed-by",
        deployed: JSON.stringify(previous),
        azure: JSON.stringify(current),
      },
    ]),
  );
  const version = {
    field: "tags/nsgfw-version",
    deployed: '"1"',
    azure: '"7"',
  };
  await sql`update resource_drift set differences=differences||${JSON.stringify([version])}::jsonb where resource_id=${asgId("batch")}`.execute(
    db,
  );
  await db.transaction().execute((trx) => transferMarkers(trx));
  expect(await drifts()).toEqual([
    { kind: "asg", resource_id: asgId("batch"), differences: [version] },
  ]);
  expect(
    (
      await sql`select distinct m.arm_state#>>'{tags,nsgfw-managed-by}' marker from deployed_member m where kind='asg'`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ marker: current }]);
  // The remaining finding still belongs to the current checkpoint.
  expect((await report(await session(randomUUID()))).resources).toMatchObject([
    { resourceId: asgId("batch"), canResolve: true },
  ]);
}, 60000);

it("takes over a marker that an earlier Copy left when the Handover of the next Copy was still open at the upgrade", async () => {
  const { fake, jobs, drift } = await estate();
  await publish(1, v1);
  await deploy(jobs, 1, "deployed");
  await drift.observe(tenantId, envId);
  const oldest = await copyAndHandOver(fake);
  // Before migration 060 the first Handover left the ASG checkpoints alone,
  // and the poll reported them.
  await sql`update deployed_member set arm_state=jsonb_set(arm_state,'{tags,nsgfw-managed-by}',to_jsonb(${oldest.previous}::text)) where kind='asg'`.execute(
    db,
  );
  await poll(drift, fake, ...oldest.ids);
  expect(await drifts()).toHaveLength(2);
  const { current, ids, owners } = await copyAndHandOver(fake, () =>
    db.transaction().execute((trx) => transferMarkers(trx)),
  );
  expect(owners()).toEqual([current]);
  expect(
    (
      await sql`select distinct arm_state#>>'{tags,nsgfw-managed-by}' marker from deployed_member where kind='asg'`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ marker: current }]);
  await poll(drift, fake, ...ids);
  expect(await drifts()).toEqual([]);
}, 60000);

it("keeps accepting the old marker of NSGs and Managed ASGs that a re-home takes to another Terraform Environment", async () => {
  const { jobs, drift } = await estate();
  await publish(1, v1);
  await deploy(jobs, 1, "deployed");
  await drift.observe(tenantId, envId);
  await sql`update deployed_state set arm_state=jsonb_set(arm_state,'{tags,nsgfw-managed-by}',to_jsonb((select id::text from nsgfw_instance)))
    where environment_id=${envId} and kind='nsg'`.execute(db);
  await sql`update environment set deployment_mode='Terraform',terraform_bootstrapped=true,
    terraform_settings=${JSON.stringify({
      owner: "test",
      name: "terraform",
      baseBranch: "main",
      pathPattern: ".",
      autoMerge: false,
      contractVersion: 1,
      applyTimeoutMinutes: 120,
    })}::jsonb where id=${envId}`.execute(db);
  const { previous, current, confirm } = await copyInstance();
  expect(await confirm()).toMatchObject({ status: 204 });
  const ids = [
    asgId("admins"),
    asgId("batch"),
    data.managedNsgId.toLowerCase(),
    zone.managedNsgId.toLowerCase(),
  ].sort();
  const accepted = async () =>
    [...(await pendingHandoverMarkers(db, tenantId))].sort(([a], [b]) =>
      a < b ? -1 : 1,
    );
  const markers = ids.map((id) => [id, { current, previous: [previous] }]);
  expect(await accepted()).toEqual(markers);

  const destination = randomUUID();
  await leaveSubscription(destination);
  await resolveFlags(10002, [zone], [data], destination, 1);
  await resolveFlags(10003, [data], [], destination, 10002);
  expect(await memberRows()).toEqual(membersOf(destination));
  expect(await accepted()).toEqual(markers);
  // The destination's next pull request replaces the old marker for good.
  await verifyHandoverMarkers(db, destination, ids);
  expect(await accepted()).toEqual([]);
}, 60000);

/** A read of the network inventory of the old Environment. */
async function readInventory(complete = true) {
  const { revision } = await db
    .selectFrom("environment")
    .select("revision")
    .where("id", "=", envId)
    .executeTakeFirstOrThrow();
  await saveNetworkRead(
    db,
    envId,
    revision,
    complete
      ? {
          ...(await estateNetwork()),
          subnets: [],
          vnets: [],
          networkInterfaces: [],
          externalAsgs: [],
        }
      : null,
  );
}
/** Managed ASGs with members in the VNet, whose subscription then leaves. */
async function leftMembers(destination?: string) {
  const e = await estate();
  await publish(1, v1);
  await deploy(e.jobs, 1, "deployed");
  await e.drift.observe(tenantId, envId);
  nic(e.fake, "vm-web2").set(asgId("batch"), asgId("admins"));
  await poll(e.drift, e.fake, nicId("vm-web2"));
  expect(await drifts()).toHaveLength(1);
  await leaveSubscription(destination);
  return e;
}
/** The VNet has no active Zone, so no flag asks anyone to resolve it. */
async function removeZones() {
  await sql`delete from rule_base_value where kind='zone'`.execute(db);
  await sql`delete from deployed_state where environment_id=${envId}`.execute(
    db,
  );
  expect((await sql`select from inventory_zone_flag`.execute(db)).rows).toEqual(
    [],
  );
}

/** A Version that keeps the Objects while the VNet has no active Zone. */
const withoutZones = (addresses: AddressObject[]): TranslationSnapshot => ({
  ...v1,
  base: { ...v1.base, zones: [], addresses },
  nsgs: [],
});
async function memberWrites(after: number) {
  return (
    await sql<{ kind: string; id: string }>`select kind,lower(resource_id) id
      from arm_resource_write where version>${after} and kind in ('createAsg','deleteAsg','updateNic') order by position`.execute(
      db,
    )
  ).rows;
}

it("keeps the Managed ASGs of a VNet without an active Zone after their subscription left, out of the way of the old Environment and ready for a return", async () => {
  const { fake, jobs, drift, sent } = await leftMembers();
  await removeZones();
  // An unreadable Environment and an open write prove nothing.
  await sql`update environment set inventory='unreadable' where id=${envId}`.execute(
    db,
  );
  await readInventory();
  await db.transaction().execute((trx) => releaseLeftMembers(trx));
  expect(await drifts()).toHaveLength(1);
  await sql`update environment set inventory='verified' where id=${envId}`.execute(
    db,
  );
  await sql`update arm_resource_write set status='uncertain' where environment_id=${envId} and version=1 and lower(resource_id)=${nicId("vm-web1")}`.execute(
    db,
  );
  await readInventory();
  expect(await drifts()).toHaveLength(1);
  await sql`update arm_resource_write set status='confirmed' where environment_id=${envId} and status='uncertain'`.execute(
    db,
  );
  // Nobody can resolve this Drift, but the checkpoints stay.
  await readInventory(false);
  expect(await drifts()).toHaveLength(1);
  await readInventory();
  expect(await drifts()).toEqual([]);
  expect(await memberRows()).toEqual(membersOf(envId));
  expect(await reconcile(drift, envId)).toEqual([
    { unavailable: false, reconciled: true },
  ]);

  await sql`update instance_recovery set since=now()`.execute(db);
  expect(
    await recoveryDifferences(
      db,
      tenantId,
      [{ scope: "instance", role: "admin" }],
      () => Promise.resolve([]),
    ),
  ).toEqual([]);
  await sql`update instance_recovery set since=null`.execute(db);

  // Neither the plan nor the final readback touches them, with their pins
  // and without.
  sent.length = 0;
  await publish(2, withoutZones(v1.base.addresses));
  await deploy(jobs, 2, "deployed");
  await publish(3, withoutZones([]));
  await deploy(jobs, 3, "deployed");
  expect(await memberWrites(1)).toEqual([]);
  expect(sent).toEqual([]);

  // Back in the Environment, the tool writes them against its checkpoints.
  await sql`insert into environment_member(environment_id,resource) values(${envId},${"/subscriptions/" + subscriptionId})`.execute(
    db,
  );
  nic(fake, "vm-web2").set(asgId("batch"));
  await publish(4, withoutZones([object("admins", ["vm-web1"])]));
  await deploy(jobs, 4, "deployed");
  expect(await memberWrites(1)).toEqual([
    { kind: "updateNic", id: nicId("vm-web2") },
    { kind: "deleteAsg", id: asgId("batch") },
  ]);
}, 60000);

it("moves the Managed ASGs of a VNet without an active Zone to the Environment that now holds the subscription", async () => {
  const destination = randomUUID();
  const { fake, jobs, sent } = await leftMembers(destination);
  const nsgs = await db.selectFrom("deployed_state").selectAll().execute();
  await removeZones();
  const mode = (value: "ARM" | "Terraform") =>
    sql`update environment set deployment_mode=${value},terraform_settings=${
      value === "ARM"
        ? null
        : JSON.stringify({
            owner: "test",
            name: "terraform",
            baseBranch: "main",
            pathPattern: ".",
            autoMerge: false,
            contractVersion: 1,
            applyTimeoutMinutes: 120,
          })
    }::jsonb where id=${destination}`.execute(db);
  // Another Deployment mode cannot take them over without a Zone.
  await mode("Terraform");
  await readInventory();
  expect(await memberRows()).toEqual(membersOf(envId));
  await mode("ARM");
  await readInventory();
  expect(await memberRows()).toEqual(membersOf(destination));
  nic(fake, "vm-web2").set(asgId("batch"));

  sent.length = 0;
  const deployThere = async (number: number) => {
    await sql`insert into arm_deployment(environment_id,version) values(${destination},${number}) on conflict do nothing`.execute(
      db,
    );
    await expect
      .poll(
        async () => {
          await jobs.deploy(tenantId, destination);
          return (
            await sql`select status,error from arm_deployment where environment_id=${destination} and version=${number}`.execute(
              db,
            )
          ).rows;
        },
        { timeout: 25000, interval: 100 },
      )
      .toEqual([{ status: "deployed", error: null }]);
  };
  // The pins still name the old Environment. The tool writes a changed
  // Object in the new one, with a Zone of the VNet and without.
  const addresses = [
    object("admins", ["vm-web1", "vm-web2"]),
    object("batch", ["vm-web2"]),
  ];
  await publish(2, withoutZones(addresses));
  await deployThere(2);
  expect(await memberWrites(1)).toEqual([
    { kind: "updateNic", id: nicId("vm-web2") },
  ]);
  for (const n of nsgs)
    await sql`insert into deployed_state(environment_id,kind,resource_id,value,arm_state)
      values(${destination},${n.kind},${n.resource_id},${JSON.stringify(n.value)}::jsonb,${n.arm_state && JSON.stringify(n.arm_state)}::jsonb)`.execute(
      db,
    );
  await publish(3, {
    ...v1,
    base: {
      ...v1.base,
      zones: [zone, data].map((z) => ({ ...z, environmentId: destination })),
      addresses,
    },
  });
  await deployThere(3);
  expect(await memberWrites(2)).toEqual([]);
}, 60000);

it("releases only the Managed ASGs of the VNet whose last flagged Zone someone forgot", async () => {
  await leftMembers();
  const other = zone.vnetId.toLowerCase() + "-other";
  await sql`insert into deployed_member(environment_id,kind,resource_id,value,arm_state)
    values(${envId},'asg',${asgId("other")},${JSON.stringify({ id: asgId("other"), environmentId: envId, vnetId: other, location: "eastus" })}::jsonb,
      ${JSON.stringify({ kind: "asg", location: "eastus", tags: {} })}::jsonb)`.execute(
    db,
  );
  await resolveFlags(2, [zone, data], []);
  expect(
    (await sql`select resource_id id from deployed_member`.execute(db)).rows,
  ).toEqual([{ id: asgId("other") }]);
}, 60000);

it("keeps the Managed ASGs of a VNet while one of its Zones is flagged, in the old Environment or in the one it moved to", async () => {
  const destination = randomUUID();
  await leftMembers(destination);
  await readInventory();
  expect(await memberRows()).toEqual(membersOf(envId));
  // The Zones moved before migration 059, and the subscription then left
  // that Environment as well.
  await sql`update rule_base_value set value=jsonb_set(value,'{environmentId}',to_jsonb(${destination}::text)) where kind='zone' and end_version is null`.execute(
    db,
  );
  const member = sql`resource=${"/subscriptions/" + subscriptionId}`;
  await sql`delete from environment_member where ${member}`.execute(db);
  await readInventory();
  expect(await memberRows()).toEqual(membersOf(envId));
  await sql`insert into environment_member(environment_id,resource) values(${destination},${"/subscriptions/" + subscriptionId})`.execute(
    db,
  );
  await sql`update environment set inventory='unreadable' where id=${destination}`.execute(
    db,
  );
  await readInventory();
  expect(await memberRows()).toEqual(membersOf(envId));
  await sql`update environment set inventory='verified' where id=${destination}`.execute(
    db,
  );
  await readInventory();
  expect(await memberRows()).toEqual(membersOf(destination));
}, 60000);
