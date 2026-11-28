import type { RuleBase } from "@nsgfw/model";
import type { TranslationSnapshot, PlacementInventory } from "@nsgfw/engine";

export interface VersionValue {
  kind: string;
  id: string;
  value: unknown;
}

export function ruleBaseValues(base: RuleBase): VersionValue[] {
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
  base.rules.forEach((rule, position) =>
    out.push({ kind: "placement", id: rule.id, value: { position } }),
  );
  return out;
}

export function translationValues(
  snapshot: Pick<
    TranslationSnapshot,
    "inventory" | "nsgs" | "placements" | "usage"
  >,
): VersionValue[] {
  const out: VersionValue[] = [];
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
