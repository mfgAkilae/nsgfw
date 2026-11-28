import { type Rule, type RuleBase } from "@nsgfw/model";
import { resolveCoverage } from "./coverage.js";
import { intersectRows } from "./import/intersection.js";
import { packRule } from "./packing.js";
import type { PackedRule, PlacementInventory } from "./types.js";

/** Reading includes disabled Rules. Their retained placement references still
 * identify Zones even when a former inventory object can no longer be placed. */
export function readableRules(
  base: RuleBase,
  inventory: PlacementInventory,
  zoneIds: ReadonlySet<string>,
  authored: ReadonlySet<string>,
  draftEdits: ReadonlySet<string>,
) {
  const coverage = resolveCoverage(base, inventory);
  const visible = new Set<string>();
  const throughChangeSet = new Set<string>();
  const outside: Rule[] = [];
  const anchors: Rule[] = [];
  for (const rule of base.rules) {
    const members = coverage.addressMembers([...rule.source, ...rule.destination], true);
    if (members.some(m => [...m.zones].some(id => zoneIds.has(id)))) {
      visible.add(rule.id);
    } else if (draftEdits.has(rule.id)) {
      visible.add(rule.id);
      throughChangeSet.add(rule.id);
    } else if (!members.some(m => m.zones.size)) {
      if (authored.has(rule.id)) visible.add(rule.id);
    } else if (draftEdits.size && !members.some(m => m.unknownPrefixes)) {
      outside.push(rule);
    }
    if (draftEdits.has(rule.id) && !members.some(m => m.unknownPrefixes))
      anchors.push(rule);
  }
  // Only rows that could compete on the same NSG and direction can affect
  // placement. Intersect the engine's packed address, protocol and port ranges.
  if (anchors.length && outside.length) {
    const index = new Map<string, PackedRule[]>();
    function* placements(rule: Rule) {
      for (const candidate of coverage.candidates({ ...rule, enabled: true })) {
        const { zoneId, direction, source, destination, services } = candidate;
        yield {
          key: direction + ":" + zoneId,
          own: coverage.zonePrefixes.get(zoneId)!,
          inbound: direction === "inbound",
          rows: packRule(rule, direction, source, destination, services),
        };
      }
    }
    for (const rule of anchors)
      for (const { key, rows } of placements(rule)) {
        const list = index.get(key) ?? [];
        for (const row of rows) list.push(row);
        index.set(key, list);
      }
    for (const rule of outside)
      for (const { key, rows, own, inbound } of placements(rule)) {
        const known = index.get(key);
        if (known && rows.some(a => known.some(b => intersectRows(a,b,own,inbound)))) {
          visible.add(rule.id);
          throughChangeSet.add(rule.id);
          break;
        }
      }
  }
  return { visible, throughChangeSet };
}
