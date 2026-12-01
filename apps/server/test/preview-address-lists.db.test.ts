import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { sql } from "kysely";
import {
  computeDraftPreview,
  createTranslationSnapshot,
  expandPreviewNsgs,
  translateDraft,
  versionWriteState,
  type DraftPreview,
} from "@nsgfw/engine";
import type { AddressObject, Zone } from "@nsgfw/model";
import {
  loadPreview,
  materializePreview,
  publishScheduledCommits,
} from "@nsgfw/db";
import {
  ruleBaseValues,
  translationValues,
} from "../../../packages/db/src/version-values.js";
import { publishVersion } from "../../../packages/db/src/versions.js";
import { publicationLock } from "../../../packages/db/src/deployment-plan.js";
import {
  app,
  approvalKey,
  base,
  db,
  edit,
  envId,
  inventory,
  options,
  origin,
  post,
  readyPreview,
  schema,
  session,
  subscriptionId,
  tenantId,
  zone,
  type Cookies,
} from "./publication-fixture.js";

// Issue 238: a Preview stores an address list that rows of several NSGs
// repeat once, and its projection shows only the lists of visible NSGs.
const actor = { id: randomUUID(), name: "Preview address list fixture" };
const network =
  "/subscriptions/" +
  subscriptionId +
  "/resourcegroups/test/providers/microsoft.network/";
const asgId = (name: string) => network + "applicationsecuritygroups/" + name;
const fleetIp = (i: number) => "10.0.0." + String(10 + i);
const crewIp = (i: number) => "10.0.0." + String(60 + i);
// Subnets without ASG support list the members' IPs.
const spokes: Zone[] = ["x", "y", "z"].map((id, i) => ({
  ...zone,
  id,
  name: id,
  subnetId: zone.vnetId + "/subnets/" + id,
  managedNsgId: network + "networksecuritygroups/nsg-" + id,
  prefixes: ["10.0." + String(i + 1) + ".0/24"],
  settings: { ...zone.settings, egressPosture: "destination-enforced" },
}));
const zones = [zone, ...spokes];
type ManagedObject = Extract<AddressObject, { kind: "managedAsg" }>;
function object(id: string, ip: (i: number) => string): ManagedObject {
  return {
    kind: "managedAsg",
    id,
    name: id,
    workloads: Array.from({ length: 40 }, (_, i) => ({
      kind: "nic" as const,
      id: network + "networkinterfaces/" + id + "-" + String(i),
      name: id + "-" + String(i),
      vnetId: zone.vnetId,
      environmentId: envId,
      managedAsgId: asgId(id),
      addresses: [{ subnetId: zone.subnetId, address: ip(i) }],
    })),
  };
}
const facts = {
  ...inventory,
  subnets: zones.map((z) => ({
    id: z.subnetId,
    vnetId: z.vnetId,
    prefixes: z.prefixes,
    region: "eastus",
    asgUnsupported: z.id !== zone.id,
  })),
};
const v1 = createTranslationSnapshot(
  {
    ...base,
    zones,
    addresses: [object("fleet", fleetIp), object("crew", crewIp)],
  },
  facts,
);
// The Preview worker's Tool path of the fixture.
const paths = [
  {
    source: { address: "192.0.2.4" },
    destination: { address: "198.51.100.53" },
    protocol: "udp" as const,
    port: 53,
  },
];

async function published() {
  const deployed = versionWriteState(v1);
  for (const [kind, id, value] of [
    ...deployed.nsgs.map((n) => ["nsg", n.managedNsgId, n] as const),
    ...deployed.subnets.map((s) => ["subnet", s.subnetId, s] as const),
  ])
    await sql`insert into deployed_state(environment_id,kind,resource_id,value) values(${envId},${kind},${id},${JSON.stringify(value)}::jsonb)
      on conflict(environment_id,kind,resource_id) do update set value=excluded.value`.execute(
      db,
    );
  await db
    .insertInto("permission_check")
    .values({
      environment_id: envId,
      scope: "/subscriptions/" + subscriptionId,
      role: "Writer",
      asg_writer: JSON.stringify({ missing: [], unverified: [] }),
      missing: [],
      unverified: [],
    })
    .execute();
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
      { setId, revision: 1, token: "test", description: "Address lists" },
      ruleBaseValues(v1.base),
      [
        ...translationValues(v1),
        { kind: "setting", id: "settleSeconds", value: 1 },
      ],
      "0".repeat(64),
      v1,
      () => {},
    );
  });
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
// The spoke NSGs let fleet and crew in by IP; the NSG of their own Zone
// lets them out by ASG.
function sources(artifact: Extract<DraftPreview, { status: "ready" }>) {
  const entries: [string, (readonly string[])[]][] = [];
  for (const n of expandPreviewNsgs(artifact.preview)) {
    const rows = n.rules.flatMap((c) =>
      "after" in c && c.after.direction === "inbound"
        ? [c.after.rule.source]
        : [],
    );
    if (rows.length) entries.push([n.managedNsgId.slice(-1), rows]);
  }
  return Object.fromEntries(entries);
}

it("stores an address list that rows of several NSGs repeat once, matches the uncached oracle and shows a reader only the lists of the NSGs it can read", async () => {
  await published();
  const ownerId = randomUUID();
  const owner = await session(ownerId);
  await edit(
    owner,
    "fleet-in",
    "Fleet in",
    "create",
    { action: "allow", source: ["fleet"], destination: ["x", "y"] },
    false,
  );
  const draft = await edit(
    owner,
    "crew-in",
    "Crew in",
    "create",
    { action: "allow", source: ["crew"], destination: ["y", "z"] },
    false,
  );
  const artifact = await ready(owner, draft);
  const fleet = Array.from({ length: 40 }, (_, i) => fleetIp(i));
  const crew = Array.from({ length: 40 }, (_, i) => crewIp(i));
  expect(
    [...(artifact.preview.addressLists ?? [])].sort((a, b) =>
      (a[0] ?? "").localeCompare(b[0] ?? ""),
    ),
  ).toEqual([fleet, crew]);
  for (const n of artifact.preview.nsgs)
    for (const c of n.rules)
      if ("after" in c && c.after.direction === "inbound")
        expect(c.after.rule.source).toHaveProperty("list");
  expect(sources(artifact)).toEqual({
    x: [fleet],
    y: expect.arrayContaining([fleet, crew]) as unknown,
    z: [crew],
  });
  expect(artifact.preview.usage.map((u) => u.managedNsgId).sort()).toEqual(
    zones.map((z) => z.managedNsgId).sort(),
  );

  // The persisted artifact equals the uncached oracle.
  const key = { set_id: draft.setId, revision: draft.revision };
  const source = await loadPreview(db, key, paths);
  if (!source) throw Error("Missing Preview source");
  const {
    rows: [stored],
  } = await sql<{
    result: DraftPreview;
  }>`select result from change_set_preview where set_id=${draft.setId} and revision=${draft.revision}`.execute(
    db,
  );
  expect(stored?.result).toEqual(
    JSON.parse(
      JSON.stringify(computeDraftPreview(materializePreview(source))),
    ) as unknown,
  );

  // A Zone editor of x alone sees fleet's IPs and none of crew's.
  const group = randomUUID();
  await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by)
    values(${tenantId},${"zone:x"},'group',${group},'editor','test')`.execute(
    db,
  );
  await sql`update auth_session set instance_admin=false,group_ids=array[${group}],group_checked_at=clock_timestamp()
    where tenant_id=${tenantId} and object_id=${ownerId}`.execute(db);
  const limited = await ready(owner, draft);
  expect(sources(limited)).toEqual({ x: [fleet] });
  // x names fleet once, so fleet stays in its row: whether y shares the list
  // stays hidden, and there is no place for crew's list either.
  expect(limited.preview).not.toHaveProperty("addressLists");
  for (const n of limited.preview.nsgs)
    for (const c of n.rules)
      if ("after" in c && c.after.direction === "inbound")
        expect(c.after.rule.source).toEqual(fleet);
  expect(JSON.stringify(limited)).not.toContain('"' + crewIp(0) + '"');
}, 60000);

type Ready = Extract<DraftPreview, { status: "ready" }>;
function call(
  cookies: Cookies,
  method: "GET" | "PUT" | "POST",
  url: string,
  payload?: object,
) {
  return app.inject({
    method,
    url,
    cookies,
    headers: { origin },
    ...(payload && { payload }),
  });
}
async function current(cookies: Cookies) {
  return (await call(cookies, "GET", "/api/change-sets/current/preview")).json<{
    revision: number;
    token: string;
    schedule?: { id: string; at: string };
  }>();
}
async function submitAndApprove(
  owner: Cookies,
  reviewer: Cookies,
  draft: { setId: string; revision: number },
) {
  const path = "/api/change-sets/" + draft.setId;
  const { token } = (await call(owner, "GET", "/api/change-sets")).json<{
    token: string;
  }>();
  const details = await call(owner, "PUT", path + "/details", {
    token,
    description: "Address lists",
    ticket: "",
  });
  expect(details.statusCode, details.body).toBe(204);
  for (const [cookies, decision] of [
    [owner, "submit"],
    [reviewer, "approve"],
  ] as const) {
    const decided = await call(cookies, "POST", path + "/decision", {
      revision: draft.revision,
      decision,
      ...(decision === "approve" && {
        approvalKey: await approvalKey(cookies, path, draft.revision),
      }),
    });
    expect(decided.statusCode, decision + " " + decided.body).toBe(204);
  }
}
// The form of a Preview computed before issue 238: every row carries its
// address list, and usage counts every NSG of the Version.
async function storeLegacyPreview(draft: { setId: string; revision: number }) {
  const key = { set_id: draft.setId, revision: draft.revision };
  const source = await loadPreview(db, key, paths);
  if (!source) throw Error("Missing Preview source");
  const { usage } = translateDraft(materializePreview(source)).preview;
  const {
    rows: [row],
  } = await sql<{
    preview: Ready["preview"];
  }>`select result->'preview' as preview from change_set_preview
    where set_id=${draft.setId} and revision=${draft.revision} and summary->>'status'='ready'`.execute(
    db,
  );
  if (!row) throw Error("Missing ready Preview");
  const { addressLists, ...preview } = row.preview;
  expect(addressLists?.length).toBeGreaterThan(0);
  expect(usage.length).toBeGreaterThan(preview.usage.length);
  await sql`update change_set_preview set result=jsonb_set(result,'{preview}',${JSON.stringify(
    { ...preview, nsgs: expandPreviewNsgs(row.preview), usage },
  )}::jsonb) where set_id=${draft.setId} and revision=${draft.revision}`.execute(
    db,
  );
}
// Fleet reaches x and y but not z, so usage of the new form leaves out z.
async function fleetDraft(owner: Cookies) {
  const draft = await edit(
    owner,
    "fleet-in",
    "Fleet in",
    "create",
    { action: "allow", source: ["fleet"], destination: ["x", "y"] },
    false,
  );
  await ready(owner, draft);
  return draft;
}
const commits = async (setId: string) =>
  (await sql`select from version_commit where set_id=${setId}`.execute(db)).rows
    .length;

it("submits, approves and commits a Preview computed before issue 238", async () => {
  await published();
  const owner = await session(randomUUID()),
    reviewer = await session(randomUUID());
  const draft = await fleetDraft(owner);
  await storeLegacyPreview(draft);
  await submitAndApprove(owner, reviewer, draft);
  const committed = await post(app, owner, {
    ...draft,
    token: (await current(owner)).token,
  });
  expect(committed.statusCode, committed.body).toBe(201);
  expect(await commits(draft.setId)).toBe(1);
}, 60000);

it("keeps the schedule of a Preview computed before issue 238 through a Folder layout edit and commits it", async () => {
  await published();
  const owner = await session(randomUUID()),
    reviewer = await session(randomUUID());
  const draft = await fleetDraft(owner);
  await storeLegacyPreview(draft);
  await submitAndApprove(owner, reviewer, draft);
  const scheduled = await call(owner, "POST", "/api/versions/schedule", {
    ...draft,
    token: (await current(owner)).token,
    schedule: { at: new Date(Date.now() + 3600000).toISOString() },
  });
  expect(scheduled.statusCode, scheduled.body).toBe(202);
  const schedule = (await current(owner)).schedule;
  if (!schedule) throw Error("Missing schedule");
  const folder = await call(owner, "POST", "/api/folders/actions", {
    token: (await current(owner)).token,
    action: "create",
    name: "Layout",
  });
  expect(folder.statusCode, folder.body).toBe(200);
  await readyPreview(owner);
  const layout = await current(owner);
  expect(layout.schedule).toEqual(schedule);
  await storeLegacyPreview({ setId: draft.setId, revision: layout.revision });
  await sql`update scheduled_commit set due_at=clock_timestamp() where set_id=${draft.setId}`.execute(
    db,
  );
  await publishScheduledCommits(
    db,
    { tenantId, paths: options.paths },
    options.commitPrecheck,
  );
  expect(
    (await sql`select reason from scheduled_commit_notice`.execute(db)).rows,
  ).toEqual([]);
  expect(await commits(draft.setId)).toBe(1);
}, 60000);

it("keeps a Preview with shared address lists away from replicas before 056", async () => {
  expect(
    (
      await sql<{
        reader: string | null;
      }>`select current_setting('nsgfw.preview_list_reader',true) as reader`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ reader: "056" }]);
  const setId = randomUUID();
  await sql`insert into user_preferences(tenant_id,object_id) values(${tenantId},${actor.id}) on conflict do nothing`.execute(
    db,
  );
  await sql`insert into change_set(id,tenant_id,owner_id,base_version,revision) values(${setId},${tenantId},${actor.id},0,2)`.execute(
    db,
  );
  const insert = (revision: number, preview: object) =>
    sql`insert into change_set_preview(set_id,revision,read_zone_operations,read_history_operations,read_import_operations,read_folder_operations,read_inventory_adopt,read_external_asgs,read_managed_asgs,read_asg_auto_adopt,read_member_writes,read_member_barriers,result,summary)
      values(${setId},${revision},true,true,true,true,true,true,true,true,true,true,${JSON.stringify({ status: "ready", preview })}::jsonb,'{}')`.execute(
      db,
    );
  await insert(1, { nsgs: [], usage: [] });
  await insert(2, { nsgs: [], usage: [], addressLists: [[fleetIp(0)]] });
  const role = "nsgfw_238_" + randomUUID().replaceAll("-", "");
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
        await sql`select set_config('nsgfw.preview_list_reader',${reader},true)`.execute(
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
    expect(await visible("056")).toEqual([1, 2]);
    // An older replica would read the rows of revision 2 without their list.
    expect(await visible("")).toEqual([1]);
  } finally {
    await sql`drop owned by ${sql.id(role)}`.execute(db);
    await sql`drop role ${sql.id(role)}`.execute(db);
  }
}, 60000);
