import { resolveCoverage, type PlacementInventory } from "@nsgfw/engine";
import {
  defaultInternalAddressSpace,
  type Rule,
  type RuleBase,
} from "@nsgfw/model";
import { zoneScopes } from "./audit-log.js";

export function editScopes(
  base: Omit<RuleBase, "internalAddressSpace">,
  rules: readonly Rule[],
  inventory: PlacementInventory | undefined,
) {
  if (!rules.length || !base.zones.length) return [];
  // A draft may contain newly onboarded Zones outside its base Version.
  // Use pinned subnet geometry where it exists and draft geometry for those additions.
  const subnets = new Map(
    inventory?.subnets?.map((s) => [s.id.toLowerCase(), s]),
  );
  for (const zone of base.zones) {
    const key = zone.subnetId.toLowerCase();
    if (!subnets.has(key))
      subnets.set(key, {
        id: zone.subnetId,
        vnetId: zone.vnetId,
        prefixes: zone.prefixes,
      });
  }
  const coverage = resolveCoverage(
    { ...base, internalAddressSpace: [...defaultInternalAddressSpace] },
    {
      applicationGatewayV2SubnetIds: [],
      outsideZonePrefixes: [],
      ...inventory,
      subnets: [...subnets.values()],
    },
  );
  const refs = [
    ...new Set(rules.flatMap((r) => [...r.source, ...r.destination])),
  ];
  const ids = new Set(
    coverage.addressMembers(refs, true).flatMap((m) => [...m.zones]),
  );
  return zoneScopes(base.zones.filter((z) => ids.has(z.id)));
}

export function usersOfObjects(
  base: Pick<RuleBase, "addresses" | "serviceGroups">,
  rules: Rule[],
  objectIds: Iterable<string>,
) {
  const ids = new Set(objectIds);
  if (!ids.size) return [];
  const parents = new Map<string, string[]>();
  for (const group of [...base.addresses, ...base.serviceGroups]) {
    if (!("members" in group)) continue;
    for (const child of group.members) {
      const list = parents.get(child) ?? [];
      list.push(group.id);
      parents.set(child, list);
    }
  }
  for (const child of ids)
    for (const parent of parents.get(child) ?? []) ids.add(parent);
  return rules.filter((r) =>
    [...r.source, ...r.destination, ...r.service].some((ref) => ids.has(ref)),
  );
}
