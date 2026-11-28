import { anyService, type Rule, type RuleBase } from "@nsgfw/model";
import { resolveCoverage } from "./coverage.js";
import { placementOverlap } from "./import/intersection.js";
import type { PlacementInventory } from "./types.js";

/** Reading includes disabled Rules. Their retained placement references still
 * identify Zones even when a former inventory object can no longer be placed. */
export function readableRules(
  base: RuleBase,
  inventory: PlacementInventory,
  zoneIds: ReadonlySet<string>,
  authored: ReadonlySet<string>,
  draftEdits: ReadonlySet<string>,
) {
  const pinned =
    inventory.subnets &&
    new Map(
      inventory.subnets.map((s) => [
        s.id.toLowerCase(),
        s.vnetId.toLowerCase(),
      ]),
    );
  const coverage = resolveCoverage(
    pinned
      ? {
          ...base,
          zones: base.zones.filter(
            (z) =>
              pinned.get(z.subnetId.toLowerCase()) === z.vnetId.toLowerCase(),
          ),
        }
      : base,
    inventory,
  );
  const services = new Set([anyService.id, ...base.services.map((s) => s.id)]);
  const available = new Set(services);
  for (const group of base.serviceGroups)
    if (group.members.every((id) => services.has(id))) available.add(group.id);
  const visible = new Set<string>();
  const throughChangeSet = new Set<string>();
  const placeable: Rule[] = [];
  const outside: Rule[] = [];
  const anchors: Rule[] = [];
  for (const rule of base.rules) {
    const members = coverage.addressMembers(
      [...rule.source, ...rule.destination],
      true,
      true,
    );
    const canPlace =
      draftEdits.size > 0 &&
      !members.some((m) => m.unknownPrefixes) &&
      rule.service.every((id) => available.has(id));
    if (canPlace)
      placeable.push(rule.enabled ? rule : { ...rule, enabled: true });
    const covered = members.some((m) => m.zones.size);
    if (
      members.some((m) => [...m.zones].some((id) => zoneIds.has(id))) ||
      (!covered && authored.has(rule.id))
    ) {
      visible.add(rule.id);
    } else if (draftEdits.has(rule.id)) {
      visible.add(rule.id);
      throughChangeSet.add(rule.id);
    } else if (covered && canPlace) {
      outside.push(rule);
    }
    if (draftEdits.has(rule.id) && canPlace) anchors.push(rule);
  }
  // Only rows that could compete on the same NSG and direction can affect
  // placement. Intersect the engine's packed address, protocol and port ranges.
  if (anchors.length && outside.length) {
    const overlaps = placementOverlap(
      { ...base, zones: coverage.zones, rules: placeable },
      inventory,
      coverage.zonePrefixes,
    );
    for (const rule of outside) {
      if (anchors.some((a) => overlaps(a.id, rule.id))) {
        visible.add(rule.id);
        throughChangeSet.add(rule.id);
      }
    }
  }
  return { visible, throughChangeSet };
}
