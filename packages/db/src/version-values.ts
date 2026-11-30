import type { Rule, RuleBase } from "@nsgfw/model";
import type { TranslationSnapshot, PlacementInventory } from "@nsgfw/engine";

import { sql, type Kysely, type RawBuilder } from "kysely";
import type { Database } from "./index.js";

type RuleBaseValue = { id: string } & (
  | { kind: "rule"; value: Rule }
  | { kind: "placement"; value: { position: number; folderId?: string | null } }
  | { kind: "folder"; value: { id: string; name: string; position: number } }
  | { kind: "address"; value: RuleBase["addresses"][number] }
  | { kind: "service"; value: RuleBase["services"][number] }
  | { kind: "serviceGroup"; value: RuleBase["serviceGroups"][number] }
  | { kind: "zone"; value: RuleBase["zones"][number] }
);

type RuleBaseInterval = RuleBaseValue & {
  first_version: number;
  end_version: number | null;
};

const ordinaryIntervals = sql<RuleBaseInterval>`(select kind,id,first_version,end_version,value
  from rule_base_value where kind<>'managedAddress')`;

export const canReadManagedPins = sql<boolean>`exists(select from pg_catalog.pg_attribute a
  where a.attrelid=pg_catalog.to_regclass('rule_base_value') and a.attname='managed_asg' and not a.attisdropped
  and not pg_catalog.row_security_active(a.attrelid)
  and pg_catalog.has_column_privilege(a.attrelid,a.attnum,'SELECT'))`;

// Normalize the storage representation before callers filter by logical Kind,
// compare interval boundaries or apply Scope. Read under the caller's own RLS.
export async function ruleBaseIntervals(db: Kysely<Database>) {
  const { rows } = await sql<{
    readable: boolean;
  }>`select ${canReadManagedPins} as readable`.execute(db);
  return rows[0]?.readable
    ? sql<RuleBaseInterval>`(select case when kind='managedAddress' then 'address' else kind end as kind,
        id,first_version,end_version,case when kind='managedAddress' then managed_asg else value end as value
        from rule_base_value)`
    : ordinaryIntervals;
}

export function versionEntities(
  db: Kysely<Database>,
  number: number,
  intervals: RawBuilder<RuleBaseInterval> = ordinaryIntervals,
) {
  return db
    .selectFrom(intervals.as("v"))
    .select(["kind", "id", "value"])
    .where("first_version", "<=", number)
    .where((eb) =>
      eb.or([eb("end_version", "is", null), eb("end_version", ">", number)]),
    )
    .$castTo<RuleBaseValue>();
}

export async function baseline(
  db: Kysely<Database>,
  version: number,
  keys?: { ids: string[]; ruleOrder: boolean; kinds?: string[] },
) {
  let query = versionEntities(db, version, await ruleBaseIntervals(db));
  if (keys) {
    const kinds = [
      ...(keys.kinds ?? []),
      ...(keys.ruleOrder ? ["rule", "placement"] : []),
    ];
    query = query.where(
      sql<boolean>`(id=any(${keys.ids}::text[]) or kind=any(${kinds}::text[]))`,
    );
  }
  const rows = await query.orderBy("kind").orderBy("id").execute();
  const rules: Rule[] = [],
    zones: RuleBase["zones"] = [],
    addresses: RuleBase["addresses"] = [],
    services: RuleBase["services"] = [],
    serviceGroups: RuleBase["serviceGroups"] = [];
  const positions = new Map<string, number>();
  for (const row of rows) {
    switch (row.kind) {
      case "rule":
        rules.push(row.value);
        break;
      case "placement":
        positions.set(row.id, row.value.position);
        break;
      case "zone":
        zones.push(row.value);
        break;
      case "address":
        addresses.push(row.value);
        break;
      case "service":
        services.push(row.value);
        break;
      case "serviceGroup":
        serviceGroups.push(row.value);
        break;
    }
  }
  rules.sort(
    (a, b) =>
      (positions.get(a.id) ?? Infinity) - (positions.get(b.id) ?? Infinity),
  );
  return { rules, zones, addresses, services, serviceGroups };
}

export interface VersionValue {
  kind: string;
  id: string;
  value: unknown;
}

export function ruleBaseValues(
  base: RuleBase,
  layout?: import("./folder-layout.js").FolderLayout,
): VersionValue[] {
  const out: VersionValue[] = [];
  for (const [collection, kind] of [
    ["rules", "rule"],
    ["zones", "zone"],
    ["addresses", "address"],
    ["services", "service"],
    ["serviceGroups", "serviceGroup"],
  ] as const) {
    for (const value of base[collection])
      out.push({ kind, id: value.id, value });
  }
  for (const folder of layout?.folders ?? [])
    out.push({ kind: "folder", id: folder.id, value: folder });
  base.rules.forEach((rule, position) => {
    const folderId =
      layout &&
      Object.hasOwn(layout.membership, rule.id) &&
      layout.membership[rule.id];
    out.push({
      kind: "placement",
      id: rule.id,
      value: { position, ...(folderId && { folderId }) },
    });
  });
  return out;
}

// Only these collections are replaced as a complete set by the translation engine.
export const translationFactKinds = [
  "nsg",
  "nsgRule",
  "usage",
  "coverage",
  "inventoryFields",
  "inventory",
] as const;

export function translationValues(
  snapshot: Pick<
    TranslationSnapshot,
    "inventory" | "nsgs" | "placements" | "usage"
  >,
): VersionValue[] {
  const out: (VersionValue & {
    kind: (typeof translationFactKinds)[number];
  })[] = [];
  for (const nsg of snapshot.nsgs) {
    const { zoneId, managedNsgId } = nsg;
    out.push({
      kind: "nsg",
      id: managedNsgId,
      value: {
        zoneId,
        managedNsgId,
        ...(nsg.retiredSubnet && { retiredSubnet: nsg.retiredSubnet }),
      },
    });
    for (const direction of ["inbound", "outbound"] as const) {
      for (const rule of nsg[direction])
        out.push({
          kind: "nsgRule",
          id: JSON.stringify([managedNsgId, direction, rule.name]),
          value: { nsg: managedNsgId, direction, rule },
        });
    }
  }
  for (const value of snapshot.usage)
    out.push({ kind: "usage", id: value.managedNsgId, value });
  for (const value of snapshot.placements ?? [])
    out.push({ kind: "coverage", id: value.zoneId, value });
  const fields = Object.keys(
    snapshot.inventory,
  ).sort() as (keyof PlacementInventory)[];
  out.push({ kind: "inventoryFields", id: "fields", value: fields });
  // Membership is a set. An unknown collection differs from a known empty collection.
  for (const field of fields) {
    const members = new Map<string, unknown>();
    for (const entry of snapshot.inventory[field] ?? []) {
      const id =
        typeof entry === "string"
          ? entry
          : "id" in entry
            ? entry.id
            : JSON.stringify([
                entry.managedNsgId,
                entry.resourceId,
                entry.limit,
              ]);
      members.set(id, entry);
    }
    for (const [key, entry] of members)
      out.push({
        kind: "inventory",
        id: JSON.stringify([field, key]),
        value: { field, entry },
      });
  }
  return out;
}
