import type { RuleBase } from "@nsgfw/model";
import { resolveCoverage } from "./coverage.js";
import { placementTargets } from "./targets.js";
import { translationResult } from "./translation-result.js";
import type { ManagedNsg, PlacementInventory, PreviousNsg } from "./types.js";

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
  const { targets, localFacts } = placementTargets(base, inventory, {
    coverage,
    targetZones,
    retained,
    placementIndex,
    candidateRuleIds,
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
