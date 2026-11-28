import type { RuleBase, Zone } from "@nsgfw/model";
import { required, resolveCoverage } from "./coverage.js";
import { effectiveOutbound, prepareEgress } from "./egress.js";
import { frame } from "./frame.js";
import { packRule } from "./packing.js";
import { targetInventory } from "./translation-result.js";
import type { ManagedNsg, PackedRule, PlacementInventory } from "./types.js";

interface ZoneRules {
  zone: Zone;
  prefixes: string[];
  inbound: PackedRule[];
  outbound: PackedRule[];
}

interface PlacementScope {
  coverage: ReturnType<typeof resolveCoverage>;
  targetZones: ReadonlySet<string>;
  retained: ReadonlyMap<string, ManagedNsg>;
  placementIndex: Map<string, Set<string>> | undefined;
  candidateRuleIds: ReadonlySet<string> | undefined;
}

export function placementTargets(
  base: RuleBase,
  inventory: PlacementInventory,
  scope?: PlacementScope,
) {
  const coverage = scope?.coverage ?? resolveCoverage(base, inventory);
  const targetZones =
    scope?.targetZones ?? new Set(coverage.zones.map((zone) => zone.id));
  const zones = new Map<string, ZoneRules>(
    coverage.zones
      .filter((z) => targetZones.has(z.id))
      .map((zone) => [
        zone.id,
        {
          zone,
          prefixes: required(coverage.zonePrefixes, zone.id, "Zone prefixes"),
          inbound: [],
          outbound: [],
        },
      ]),
  );
  for (const rule of base.rules) {
    if (scope?.candidateRuleIds && !scope.candidateRuleIds.has(rule.id))
      continue;
    for (const candidate of coverage.candidates(rule, targetZones)) {
      scope?.placementIndex?.get(candidate.zoneId)?.add(rule.id);
      const target = required(zones, candidate.zoneId, "placement Zone");
      const rows = packRule(
        rule,
        candidate.direction,
        candidate.source,
        candidate.destination,
        candidate.services,
      );
      for (const row of rows) target[candidate.direction].push(row);
    }
  }

  const localFacts = targetInventory(inventory);
  const facts = prepareEgress(
    base.internalAddressSpace,
    coverage.zones.map((zone) => ({
      zone,
      prefixes: required(coverage.zonePrefixes, zone.id, "Zone prefixes"),
      get inbound() {
        const target = zones.get(zone.id);
        if (target) return target.inbound;
        const stored = scope?.retained.get(zone.id);
        if (!stored)
          throw new RangeError(`Missing stored NSG for Zone: ${zone.id}`);
        return stored.inbound.filter(
          (r): r is PackedRule & { priority: number } =>
            r.origin.kind === "rule",
        );
      },
    })),
    inventory,
    () => coverage.space,
  );
  const targets = [...zones.values()].map((rules) => {
    const { gateway } = localFacts(rules.zone);
    const outbound = effectiveOutbound(
      rules.outbound,
      rules.zone,
      gateway,
      facts,
    );
    const fixed = frame(
      rules.zone,
      rules.prefixes,
      gateway,
      base.internalAddressSpace,
    );
    return {
      fixed,
      subnetId: rules.zone.subnetId,
      dualStack:
        rules.zone.prefixes.some((p) => p.includes(":")) &&
        rules.zone.prefixes.some((p) => !p.includes(":")),
      inbound: rules.inbound,
      outbound,
    };
  });
  return { targets, localFacts };
}
