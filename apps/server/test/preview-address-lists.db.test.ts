import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { sql } from "kysely";
import {
  computeDraftPreview,
  createTranslationSnapshot,
  expandPreviewNsgs,
  versionWriteState,
  type DraftPreview,
} from "@nsgfw/engine";
import type { AddressObject, Zone } from "@nsgfw/model";
import { loadPreview, materializePreview } from "@nsgfw/db";
import {
  ruleBaseValues,
  translationValues,
} from "../../../packages/db/src/version-values.js";
import { publishVersion } from "../../../packages/db/src/versions.js";
import { publicationLock } from "../../../packages/db/src/deployment-plan.js";
import {
  app,
  base,
  db,
  edit,
  envId,
  inventory,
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
  for (const [kind, items, key] of [
    ["nsg", deployed.nsgs, "managedNsgId"],
    ["subnet", deployed.subnets, "subnetId"],
  ] as const)
    for (const value of items) {
      const id = (value as Record<typeof key, string>)[key];
      await sql`insert into deployed_state(environment_id,kind,resource_id,value) values(${envId},${kind},${id},${JSON.stringify(value)}::jsonb)
        on conflict(environment_id,kind,resource_id) do update set value=excluded.value`.execute(
        db,
      );
    }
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

  // A Zone editor of x alone sees the list of x and none of crew's IPs.
  const group = randomUUID();
  await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by)
    values(${tenantId},${"zone:x"},'group',${group},'editor','test')`.execute(
    db,
  );
  await sql`update auth_session set instance_admin=false,group_ids=array[${group}],group_checked_at=clock_timestamp()
    where tenant_id=${tenantId} and object_id=${ownerId}`.execute(db);
  const limited = await ready(owner, draft);
  expect(sources(limited)).toEqual({ x: [fleet] });
  expect(limited.preview.addressLists?.filter((list) => list.length)).toEqual([
    fleet,
  ]);
  expect(JSON.stringify(limited)).not.toContain('"' + crewIp(0) + '"');
}, 60000);
