import type { RuleBase, Zone } from "@nsgfw/model";
import { required, resolveCoverage } from "./coverage.js";
import { effectiveOutbound, prepareEgress } from "./egress.js";
import { frame } from "./frame.js";
import { packRule } from "./packing.js";
import { targetInventory, translationResult } from "./translation-result.js";
import type {
  ManagedNsg,
  PackedRule,
  PlacementInventory,
  PreviousNsg,
} from "./types.js";

interface ZoneRules {
  zone: Zone;
  prefixes: string[];
  inbound: PackedRule[];
  outbound: PackedRule[];
}

export function translateTargets(
  base: RuleBase,
  inventory: PlacementInventory,
  previous: readonly PreviousNsg[],
  coverage: ReturnType<typeof resolveCoverage>,
  targetZones: ReadonlySet<string>,
  retained: ReadonlyMap<string, ManagedNsg>,
  placementIndex?: Map<string, Set<string>>,
  candidateRuleIds?: ReadonlySet<string>,
) {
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
    if (candidateRuleIds && !candidateRuleIds.has(rule.id)) continue;
    for (const candidate of coverage.candidates(rule, targetZones)) {
      placementIndex?.get(candidate.zoneId)?.add(rule.id);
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
        const stored = retained.get(zone.id);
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
      inbound: rules.inbound,
      outbound,
    };
  });
  return translationResult(base.rules, targets, localFacts, previous);
}

/** Translate a validated Rule base against its pinned inventory. */
export function translate(
  base: RuleBase,
  inventory: PlacementInventory,
  previous: readonly PreviousNsg[] = [],
): ManagedNsg[] {
  return translateWithDiagnostics(base, inventory, previous).nsgs;
}

export function translateWithDiagnostics(
  base: RuleBase,
  inventory: PlacementInventory,
  previous: readonly PreviousNsg[] = [],
) {
  const coverage = resolveCoverage(base, inventory);
  return translateTargets(
    base,
    inventory,
    previous,
    coverage,
    new Set(base.zones.map((z) => z.id)),
    new Map(),
  );
}
