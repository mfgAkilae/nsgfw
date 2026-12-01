import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { sql } from "kysely";
import {
  createTranslationSnapshot,
  versionWriteState,
  type DraftPreview,
  type NsgRule,
  type PreviewSummary,
  type TranslationSnapshot,
} from "@nsgfw/engine";
import type { AddressObject, Zone } from "@nsgfw/model";
import type { CheckPlannedPolicies, PrecheckResource } from "@nsgfw/db";
import { deploymentPrecheck } from "../src/deployment-precheck.js";
import { policyGate } from "../src/policy-precheck.js";
import {
  ruleBaseValues,
  translationValues,
} from "../../../packages/db/src/version-values.js";
import { publishVersion } from "../../../packages/db/src/versions.js";
import { publicationLock } from "../../../packages/db/src/deployment-plan.js";
import {
  allowCommit,
  app,
  base,
  db,
  edit,
  envId,
  inventory,
  origin,
  post,
  restartServer,
  schema,
  session,
  subscriptionId,
  tenantId,
  zone,
  type Cookies,
} from "./publication-fixture.js";

const actor = { id: randomUUID(), name: "Preview member write fixture" };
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
const facts = {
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
  facts,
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
    description: "preview member write fixture",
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
const v1: TranslationSnapshot = {
  ...first,
  base: {
    ...first.base,
    addresses: [object("admins", ["vm-web1"]), object("batch", ["vm-web2"])],
  },
  nsgs: policies([
    rule("rdp", 101, asgId("admins"), 3389),
    rule("sql", 102, asgId("batch"), 1433),
  ]),
};

/** The ARM state a Deployment confirms for a Managed ASG it created. */
async function deployedAsgState() {
  const {
    rows: [instance],
  } = await sql<{ id: string }>`select id from nsgfw_instance`.execute(db);
  if (!instance) throw Error("Missing Instance");
  const tags = { "nsgfw-managed-by": instance.id };
  return { kind: "asg", location: "eastus", tags };
}

/** Version 1 references two Managed ASGs that no Deployment has written yet. */
async function published(
  version = v1,
  deployed = versionWriteState({ ...first, nsgs: policies([]) }),
) {
  for (const z of [zone, data]) {
    const policy = deployed.nsgs.find((n) => n.zoneId === z.id);
    const subnet = deployed.subnets.find((s) => s.zoneId === z.id);
    if (!policy || !subnet) throw Error("Missing baseline");
    for (const [kind, id, value] of [
      ["nsg", z.managedNsgId, policy],
      ["subnet", z.subnetId, subnet],
    ] as const)
      await sql`insert into deployed_state(environment_id,kind,resource_id,value) values(${envId},${kind},${id},${JSON.stringify(value)}::jsonb)
        on conflict(environment_id,kind,resource_id) do update set value=excluded.value`.execute(
        db,
      );
  }
  const setId = randomUUID();
  await db.transaction().execute(async (trx) => {
    await publicationLock.execute(trx);
    await sql`insert into user_preferences(tenant_id,object_id) values(${tenantId},${actor.id}) on conflict do nothing`.execute(
      trx,
    );
    await sql`insert into change_set(id,tenant_id,owner_id,base_version,revision) values(${setId},${tenantId},${actor.id},0,1)`.execute(
      trx,
    );
    await publishVersion(
      trx,
      1,
      actor,
      { setId, revision: 1, token: "test", description: "Member writes" },
      ruleBaseValues(version.base),
      [
        ...translationValues(version),
        { kind: "setting", id: "settleSeconds", value: 1 },
      ],
      "0".repeat(64),
      version,
      () => {},
    );
  });
}

async function draftWithPreview(cookies: Cookies) {
  const draft = await edit(
    cookies,
    "noop",
    "Unrelated rule",
    "create",
    { enabled: false },
    false,
  );
  return { draft, artifact: await ready(cookies, draft) };
}
async function ready(
  cookies: Cookies,
  draft: { setId: string; revision: number },
) {
  const read = async () =>
    (
      await app.inject({
        cookies,
        url:
          "/api/change-sets/" +
          draft.setId +
          "/previews/" +
          String(draft.revision),
      })
    ).json<{ artifact: DraftPreview | null }>().artifact;
  await expect
    .poll(async () => (await read())?.status, { timeout: 15000 })
    .toBe("ready");
  const artifact = await read();
  if (artifact?.status !== "ready")
    throw Error("Expected a ready Preview: " + JSON.stringify(artifact));
  return artifact;
}
async function summary(cookies: Cookies) {
  return (
    await app.inject({ url: "/api/change-sets/current/preview", cookies })
  ).json<{ summary: PreviewSummary }>().summary;
}
const writes = (artifact: Extract<DraftPreview, { status: "ready" }>) =>
  artifact.plan.writes.map((w) => [w.kind, w.resourceId.toLowerCase()]);
const memberWrites = [
  ["createAsg", asgId("admins")],
  ["createAsg", asgId("batch")],
  ["updateNic", nicId("vm-web1")],
  ["updateNic", nicId("vm-web2")],
];

it("counts Managed ASG and network interface writes with their member steps in the Preview and the commit bar, scoped to readers of their Zones", async () => {
  await published();
  const ownerId = randomUUID();
  const owner = await session(ownerId);
  const { artifact } = await draftWithPreview(owner);
  // Under the Deployed NSG contents both joins change no flow, so they form
  // the first member step. The NSG write that opens rdp and sql comes after.
  expect(writes(artifact)).toEqual([
    ...memberWrites,
    ["updateNsg", data.managedNsgId.toLowerCase()],
  ]);
  const nsg = "nsg:" + data.managedNsgId.toLowerCase();
  expect(
    artifact.plan.edges
      .filter((e) => e.after === nsg && e.wait === "settle")
      .map((e) => e.before),
  ).toEqual(["nic1:" + nicId("vm-web1"), "nic1:" + nicId("vm-web2")]);
  expect(artifact.plan.steps).toHaveLength(3);
  expect(await summary(owner)).toMatchObject({
    status: "ready",
    writes: 5,
    steps: 3,
  });

  // A Zone editor of data alone sees neither the network interfaces nor
  // their Managed ASGs.
  const group = randomUUID();
  await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by)
    values(${tenantId},${"zone:" + data.id},'group',${group},'editor','test')`.execute(
    db,
  );
  await sql`update auth_session set instance_admin=false,group_ids=array[${group}],group_checked_at=clock_timestamp()
    where tenant_id=${tenantId} and object_id=${ownerId}`.execute(db);
  const limited = await ready(owner, await current(owner));
  expect(writes(limited)).toEqual([
    ["updateNsg", data.managedNsgId.toLowerCase()],
  ]);
  expect(JSON.stringify(limited.plan)).not.toContain("networkinterfaces");
  expect(JSON.stringify(limited.plan)).not.toContain("10.0.0.4");
  expect(await summary(owner)).toMatchObject({ writes: 1, steps: 1 });

  // The Zone of the network interfaces makes them and their ASGs readable.
  await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by)
    values(${tenantId},${"zone:" + zone.id},'group',${group},'viewer','test')`.execute(
    db,
  );
  expect(writes(await ready(owner, await current(owner)))).toEqual(
    writes(artifact),
  );
  expect(await summary(owner)).toMatchObject({ writes: 5, steps: 3 });
}, 60000);

async function current(cookies: Cookies) {
  const body = (
    await app.inject({ url: "/api/change-sets/current/preview", cookies })
  ).json<{ setId: string; revision: number }>();
  return { setId: body.setId, revision: body.revision };
}

it("refreshes the Review at Commit when the member writes changed after the Preview", async () => {
  await published();
  const owner = await session(randomUUID());
  await allowCommit(owner);
  const { draft } = await draftWithPreview(owner);
  // A Deployment confirmed vm-web1 in admins after the Preview was computed.
  const asg = {
    id: asgId("admins"),
    environmentId: envId,
    vnetId: zone.vnetId.toLowerCase(),
    location: "eastus",
  };
  const nic = {
    nicId: nicId("vm-web1"),
    environmentId: envId,
    vnetId: zone.vnetId.toLowerCase(),
    ips: [ips["vm-web1"]],
    asgs: [asg.id],
    region: "eastus",
  };
  for (const [kind, resource, value, state] of [
    ["asg", asg.id, asg, await deployedAsgState()],
    ["nic", nic.nicId, nic, { kind: "nic", asgs: [asg.id], managed: [asg.id] }],
  ] as const)
    await sql`insert into deployed_member(environment_id,kind,resource_id,value,arm_state,confirmed_at)
      values(${envId},${kind},${resource},${JSON.stringify(value)}::jsonb,${JSON.stringify(state)}::jsonb,clock_timestamp())`.execute(
      db,
    );
  const committed = await post(app, owner, draft);
  expect(committed.statusCode, committed.body).toBe(409);
  expect(committed.json()).toEqual({ reason: "previewChanged" });
  expect(
    (await sql`select number from version_commit where number>1`.execute(db))
      .rows,
  ).toEqual([]);
  const next = await current(owner);
  expect(next.revision).toBe(draft.revision + 1);
  expect(writes(await ready(owner, next))).toEqual([
    ["createAsg", asgId("batch")],
    ["updateNic", nicId("vm-web2")],
    ["updateNsg", data.managedNsgId.toLowerCase()],
  ]);
}, 60000);

it("pre-checks Managed ASG and network interface writes in the Policy pre-check and at Commit", async () => {
  await published();
  const checked: Parameters<CheckPlannedPolicies>[0][] = [];
  const committed: PrecheckResource[][] = [];
  await restartServer("app", {
    checkPlannedPolicies: (planned) => {
      checked.push(planned);
      return Promise.resolve({ blocked: false, findings: [] });
    },
    commitPrecheck: (resources) => {
      committed.push(resources);
      return Promise.resolve(null);
    },
  });
  const owner = await session(randomUUID());
  await allowCommit(owner);
  const { draft } = await draftWithPreview(owner);
  const policy = await app.inject({
    url:
      "/api/change-sets/" +
      draft.setId +
      "/previews/" +
      String(draft.revision) +
      "/policy-check",
    method: "POST",
    cookies: owner,
    headers: { origin },
  });
  expect(policy.statusCode, policy.body).toBe(200);
  expect(policy.json()).toMatchObject({ blocked: false, findings: [] });
  const marker = { "nsgfw-managed-by": expect.any(String) as string };
  const created = {
    kind: "createAsg",
    target: {
      kind: "asg",
      location: "eastus",
      tags: { ...marker, "nsgfw-version": "2" },
    },
  };
  // Like the Deployment, a membership write covers every Managed ASG of the
  // interface's VNet.
  const managed = [asgId("admins"), asgId("batch")];
  const joined = (name: string) => ({
    kind: "updateNic",
    target: { kind: "nic", asgs: [asgId(name)], managed },
  });
  expect(
    checked.flat().map(({ resourceId, ...w }) => ({
      ...w,
      resourceId: resourceId.toLowerCase(),
    })),
  ).toEqual([
    { ...created, resourceId: asgId("admins") },
    { ...created, resourceId: asgId("batch") },
    { ...joined("admins"), resourceId: nicId("vm-web1") },
    { ...joined("batch"), resourceId: nicId("vm-web2") },
    {
      kind: "updateNsg",
      resourceId: data.managedNsgId.toLowerCase(),
      target: expect.objectContaining({ kind: "nsg" }) as unknown,
    },
  ]);

  const commit = await post(app, owner, draft);
  expect(commit.statusCode, commit.body).toBe(201);
  expect(
    committed.flat().map(({ resourceId, ...w }) => ({
      ...w,
      resourceId: resourceId.toLowerCase(),
    })),
  ).toEqual(
    expect.arrayContaining([
      {
        ...created,
        resourceId: asgId("admins"),
        environmentId: envId,
        region: "eastus",
        previous: null,
      },
      {
        ...joined("admins"),
        resourceId: nicId("vm-web1"),
        environmentId: envId,
        region: "eastus",
        previous: { kind: "nic", asgs: [], managed },
      },
    ]),
  );
  expect(committed.flat()).toHaveLength(5);
}, 60000);

it("keeps Previews with member writes away from older Preview workers and readers", async () => {
  await published();
  const owner = await session(randomUUID());
  const { draft } = await draftWithPreview(owner);
  expect(
    (
      await sql`select read_member_writes from change_set_preview where set_id=${draft.setId}`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ read_member_writes: true }]);
  // An older worker does not set the marker and plans without member writes.
  const older = (setId: string, result: object) =>
    sql`insert into change_set_preview(set_id,revision,read_zone_operations,read_history_operations,read_import_operations,read_folder_operations,read_inventory_adopt,read_external_asgs,read_managed_asgs,result,summary)
      values(${setId},${draft.revision + 1},true,true,true,true,true,true,true,${JSON.stringify(result)}::jsonb,'{}')`.execute(
      db,
    );
  await expect(older(draft.setId, { status: "ready" })).rejects.toThrow(
    "Member steps require a capable Preview worker",
  );

  const role = "nsgfw_205_" + randomUUID().replaceAll("-", "");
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
        await sql`select set_config('nsgfw.member_write_reader',${reader},true)`.execute(
          trx,
        );
        return (
          await sql<{
            writes: number;
          }>`select jsonb_array_length(result->'plan'->'writes') writes from change_set_preview where set_id=${draft.setId}`.execute(
            trx,
          )
        ).rows;
      });
    expect(await visible("048")).toEqual([{ writes: 5 }]);
    // An older replica would count and compare the plan without these writes.
    expect(await visible("")).toEqual([]);
  } finally {
    await sql`drop owned by ${sql.id(role)}`.execute(db);
    await sql`drop role ${sql.id(role)}`.execute(db);
  }
}, 60000);

/** Confirms Deployed Managed ASGs and their network interface members. */
async function deployMembers(groups: Record<string, string[]>) {
  const nics = new Map<string, string[]>();
  for (const [name, members] of Object.entries(groups)) {
    const asg = {
      id: asgId(name),
      environmentId: envId,
      vnetId: zone.vnetId.toLowerCase(),
      location: "eastus",
    };
    const state = await deployedAsgState();
    await sql`insert into deployed_member(environment_id,kind,resource_id,value,arm_state,confirmed_at)
      values(${envId},'asg',${asg.id},${JSON.stringify(asg)}::jsonb,${JSON.stringify(state)}::jsonb,clock_timestamp())`.execute(
      db,
    );
    for (const member of members)
      nics.set(member, [...(nics.get(member) ?? []), asg.id].sort());
  }
  for (const [name, asgs] of nics) {
    const nic = {
      nicId: nicId(name),
      environmentId: envId,
      vnetId: zone.vnetId.toLowerCase(),
      ips: [ips[name]],
      asgs,
      region: "eastus",
    };
    const state = { kind: "nic", asgs, managed: asgs };
    await sql`insert into deployed_member(environment_id,kind,resource_id,value,arm_state,confirmed_at)
      values(${envId},'nic',${nic.nicId},${JSON.stringify(nic)}::jsonb,${JSON.stringify(state)}::jsonb,clock_timestamp())`.execute(
      db,
    );
  }
}

// vm-web2 moves from batch to admins: it leaves batch in the first member
// step and joins admins in the second.
const moved: TranslationSnapshot = {
  ...v1,
  base: {
    ...v1.base,
    addresses: [
      object("admins", ["vm-web1", "vm-web2"]),
      object("batch", ["vm-app1"]),
    ],
  },
};
async function publishedMove() {
  await published(moved, versionWriteState(moved));
  await deployMembers({ admins: ["vm-web1"], batch: ["vm-web2", "vm-app1"] });
}
const moveWrites = [
  "nic1:" + nicId("vm-web2"),
  "nsg:" + data.managedNsgId.toLowerCase(),
  "nic2:" + nicId("vm-web2"),
];
const nicWrites = <T extends { kind: string }>(list: T[][]) =>
  list.flat().filter((w) => w.kind === "updateNic");
const policyCheck = (
  cookies: Cookies,
  draft: { setId: string; revision: number },
  kind = "policy-check",
) =>
  app.inject({
    url:
      "/api/change-sets/" +
      draft.setId +
      "/previews/" +
      String(draft.revision) +
      "/" +
      kind,
    method: "POST",
    cookies,
    headers: { origin },
  });
async function submit(
  cookies: Cookies,
  draft: { setId: string; revision: number },
) {
  const path = "/api/change-sets/" + draft.setId;
  const { token } = (
    await app.inject({ url: "/api/change-sets", cookies })
  ).json<{ token: string }>();
  const details = await app.inject({
    method: "PUT",
    url: path + "/details",
    cookies,
    headers: { origin },
    payload: { token, description: "Member writes", ticket: "" },
  });
  expect(details.statusCode, details.body).toBe(204);
  return app.inject({
    method: "POST",
    url: path + "/decision",
    cookies,
    headers: { origin },
    payload: { decision: "submit", revision: draft.revision },
  });
}
const finding = (resourceId: string, effect: string) => ({
  resourceId,
  assignmentId: "local-test",
  displayName: "Member policy",
  effect,
  ruleName: null,
  reason: "Local policy",
});

it("pre-checks the second member step of a network interface as its final membership", async () => {
  await publishedMove();
  const checked: Parameters<CheckPlannedPolicies>[0][] = [];
  const committed: PrecheckResource[][] = [];
  await restartServer("app", {
    checkPlannedPolicies: (planned) => {
      checked.push(planned);
      return Promise.resolve({ blocked: false, findings: [] });
    },
    commitPrecheck: (resources) => {
      committed.push(resources);
      return Promise.resolve(null);
    },
  });
  const owner = await session(randomUUID());
  await allowCommit(owner);
  const { draft, artifact } = await draftWithPreview(owner);
  expect(artifact.plan.writes.map((w) => w.id)).toEqual(moveWrites);
  const policy = await policyCheck(owner, draft);
  expect(policy.statusCode, policy.body).toBe(200);
  const nic = nicId("vm-web2");
  const managed = [asgId("admins"), asgId("batch")];
  expect(
    nicWrites(checked).map((w) => [
      w.kind,
      w.resourceId.toLowerCase(),
      w.target,
    ]),
  ).toEqual([
    ["updateNic", nic, { kind: "nic", asgs: [], managed }],
    ["updateNic", nic, { kind: "nic", asgs: [asgId("admins")], managed }],
  ]);
  const commit = await post(app, owner, draft);
  expect(commit.statusCode, commit.body).toBe(201);
  expect(nicWrites(committed).map((w) => [w.target, w.previous])).toEqual([
    [
      { kind: "nic", asgs: [], managed },
      { kind: "nic", asgs: [asgId("batch")], managed },
    ],
    [
      { kind: "nic", asgs: [asgId("admins")], managed },
      { kind: "nic", asgs: [asgId("batch")], managed },
    ],
  ]);
}, 60000);

it("blocks the Preview, the submit and the Commit on a Deny of a network interface write", async () => {
  await published();
  const nic = nicId("vm-web1");
  const deny = (planned: readonly { resourceId: string }[]) => {
    const findings = planned
      .filter((w) => w.resourceId.toLowerCase() === nic)
      .map((w) => finding(w.resourceId, "Deny"));
    return Promise.resolve({ blocked: findings.length > 0, findings });
  };
  await restartServer("app", {
    checkPlannedPolicies: deny,
    commitPrecheck: policyGate(deny),
  });
  const owner = await session(randomUUID());
  await allowCommit(owner);
  const { draft } = await draftWithPreview(owner);
  const policy = await policyCheck(owner, draft);
  expect(policy.statusCode, policy.body).toBe(200);
  expect(policy.json()).toMatchObject({
    blocked: true,
    findings: [{ resourceId: nic, effect: "Deny" }],
  });
  const commit = await post(app, owner, draft);
  expect(commit.statusCode, commit.body).toBe(409);
  expect(commit.json()).toEqual({
    reason: "precheckFailed",
    detail: "Azure Policy denies a planned write.",
  });
  const submitted = await submit(owner, draft);
  expect(submitted.statusCode, submitted.body).toBe(409);
  expect(submitted.json()).toEqual({ reason: "policyDenied" });
}, 60000);

it("blocks the Commit on drift of a network interface membership", async () => {
  await publishedMove();
  const nic = nicId("vm-web2");
  let live: string[] = [];
  await restartServer("app", {
    commitPrecheck: deploymentPrecheck({
      get: (id) =>
        Promise.resolve(
          id.toLowerCase() === nic
            ? {
                location: "eastus",
                properties: {
                  ipConfigurations: [
                    {
                      name: "ipconfig1",
                      properties: {
                        privateIPAddress: ips["vm-web2"],
                        privateIPAddressVersion: "IPv4",
                        applicationSecurityGroups: live.map((id) => ({ id })),
                      },
                    },
                  ],
                },
              }
            : null,
        ),
      nsgUsage: () => Promise.resolve({ currentValue: 0, limit: 100 }),
    }),
  });
  const owner = await session(randomUUID());
  await allowCommit(owner);
  const { draft, artifact } = await draftWithPreview(owner);
  expect(artifact.plan.writes.map((w) => w.id)).toEqual(moveWrites);
  // Someone removed vm-web2 from batch in Azure.
  const drifted = await post(app, owner, draft);
  expect(drifted.statusCode, drifted.body).toBe(409);
  const body = drifted.json<{ reason: string; detail: string }>();
  expect([body.reason, body.detail.toLowerCase()]).toEqual([
    "precheckFailed",
    "drift: " + nic,
  ]);
  // With the membership in place, the first drift is the NSG this reader
  // does not return.
  live = [asgId("batch")];
  const next = await post(app, owner, draft);
  expect(next.json<{ detail: string }>().detail.toLowerCase()).toBe(
    "drift: " + data.managedNsgId.toLowerCase(),
  );
}, 60000);

it("keeps the emergency write key of member writes from the Preview to the Commit", async () => {
  await publishedMove();
  const checked: Parameters<CheckPlannedPolicies>[0][] = [];
  await restartServer("app", {
    checkPlannedPolicies: (planned) => {
      checked.push(planned);
      return Promise.resolve({ blocked: false, findings: [] });
    },
    commitPrecheck: () => Promise.resolve("Stage 1 does not run"),
  });
  const admin = await session(randomUUID());
  const { draft } = await draftWithPreview(admin);
  const preview = await policyCheck(admin, draft, "emergency");
  expect(preview.statusCode, preview.body).toBe(200);
  expect(nicWrites(checked)).toHaveLength(2);
  const { reviewKey } = preview.json<{ reviewKey: string }>();
  const commit = await app.inject({
    url: "/api/versions/emergency",
    method: "POST",
    headers: { origin },
    cookies: admin,
    payload: {
      ...draft,
      emergency: { reason: "Restore access", reviewKey, waivers: {} },
    },
  });
  expect(commit.statusCode, commit.body).toBe(201);
}, 60000);

it("shows a scoped approver the Policy evidence of the member writes they can read", async () => {
  // admins loses its last member and is deleted after vm-web1 leaves it.
  const retired: TranslationSnapshot = {
    ...v1,
    base: { ...v1.base, addresses: [object("batch", ["vm-web2"])] },
    nsgs: policies([rule("sql", 102, asgId("batch"), 1433)]),
  };
  await published(retired, versionWriteState(retired));
  await deployMembers({ admins: ["vm-web1"], batch: ["vm-web2"] });
  await restartServer("app", {
    checkPlannedPolicies: (planned) =>
      Promise.resolve({
        blocked: false,
        findings: planned.map((w) => finding(w.resourceId, "Audit")),
      }),
  });
  const owner = await session(randomUUID());
  const { draft, artifact } = await draftWithPreview(owner);
  expect(writes(artifact)).toEqual([
    ["updateNic", nicId("vm-web1")],
    ["updateNsg", data.managedNsgId.toLowerCase()],
    ["deleteAsg", asgId("admins")],
  ]);
  const submitted = await submit(owner, draft);
  expect(submitted.statusCode, submitted.body).toBe(204);
  const approverId = randomUUID();
  await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by)
    values(${tenantId},${"zone:" + zone.id},'user',${approverId},'approver','test')`.execute(
    db,
  );
  const approver = await session(approverId, false);
  const reviews = (
    await app.inject({ url: "/api/change-sets/reviews", cookies: approver })
  ).json<
    {
      id: string;
      policy?: {
        findings: { resourceId: string; effect: string }[];
        unverifiedDeletes: string[];
      };
    }[]
  >();
  const review = reviews.find((r) => r.id === draft.setId);
  expect(
    review?.policy?.findings.map((f) => [f.resourceId.toLowerCase(), f.effect]),
  ).toEqual([
    [nicId("vm-web1"), "Audit"],
    [asgId("admins"), "Audit"],
  ]);
  expect(
    review?.policy?.unverifiedDeletes.map((id) => id.toLowerCase()),
  ).toEqual([asgId("admins")]);
}, 60000);
