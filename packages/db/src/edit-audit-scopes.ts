import { resolveCoverage, type PlacementInventory } from "@nsgfw/engine";
import {
  anyAddress,
  defaultInternalAddressSpace,
  type Rule,
  type RuleBase,
} from "@nsgfw/model";
import { zoneScopes } from "./audit-log.js";
import {
  isRetainedRuleBase,
  type PublishedRuleBase,
} from "./published-rule-base.js";
import { pinnedInventory } from "./zone-onboarding.js";

export function editScopes(
  base: Omit<RuleBase, "internalAddressSpace">,
  rules: readonly Rule[],
  inventory: PlacementInventory | undefined,
) {
  if (!rules.length || !base.zones.length) return [];
  return createEditScopeResolver(base, inventory)(rules);
}

function createEditScopeResolver(
  base: Omit<RuleBase, "internalAddressSpace">,
  inventory: PlacementInventory | undefined,
) {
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
  // A Rebase can leave an address reference unresolved until its Author repairs
  // the draft. Keep the known Scopes of each remaining reference in the Audit.
  const known = new Set([
    anyAddress.id,
    ...base.addresses.map((o) => o.id),
    ...base.zones.map((z) => z.id),
  ]);
  const addresses = base.addresses.map((o) =>
    o.kind === "addressGroup"
      ? { ...o, members: o.members.filter((id) => known.has(id)) }
      : o,
  );
  const coverage = resolveCoverage(
    {
      ...base,
      addresses,
      internalAddressSpace: [...defaultInternalAddressSpace],
    },
    {
      applicationGatewayV2SubnetIds: [],
      outsideZonePrefixes: [],
      ...inventory,
      subnets: [...subnets.values()],
    },
    undefined,
    // A retained geometry can outlive an edit. Keep per-object coverage sets
    // local so overlapping prefixes cannot grow a cache across requests.
    { retainAddressMembers: false },
  );
  return (rules: readonly Rule[]) => {
    const refs = [
      ...new Set(rules.flatMap((r) => [...r.source, ...r.destination])),
    ];
    const ids = new Set(
      coverage
        .addressMembers(
          refs.filter((id) => known.has(id)),
          true,
        )
        .flatMap((m) => [...m.zones]),
    );
    return zoneScopes(base.zones.filter((z) => ids.has(z.id)));
  };
}

const publishedResolvers = new WeakMap<
  PublishedRuleBase,
  { key: string; resolve: ReturnType<typeof createEditScopeResolver> }
>();

/** The caller reads inventory in its current workspace transaction. */
export function publishedEditScopeResolver(
  base: PublishedRuleBase,
  inventory: PlacementInventory | undefined,
) {
  if (!isRetainedRuleBase(base) || !base.zones.length) return;
  const key = JSON.stringify(inventory ?? null);
  if (key.length > 8 * 1024 * 1024) return;
  const previous = publishedResolvers.get(base);
  if (previous?.key === key) return previous.resolve;
  const resolve = createEditScopeResolver(
    base,
    pinnedInventory(inventory, base.zones, []),
  );
  publishedResolvers.set(base, { key, resolve });
  return resolve;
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

/** Resolve the actual touched entities on either side of a Rebase decision. */
export function rebaseScopes(
  base: Omit<RuleBase, "internalAddressSpace">,
  inventory: PlacementInventory | undefined,
  rules: Set<string>,
  objects: Set<string>,
  zones: Set<string>,
) {
  return [
    ...zoneScopes(base.zones.filter((zone) => zones.has(zone.id))),
    ...editScopes(
      base,
      [
        ...base.rules.filter((rule) => rules.has(rule.id)),
        ...usersOfObjects(base, base.rules, objects),
      ],
      inventory,
    ),
  ];
}
