import type { RuleBase } from "@nsgfw/model";
import { placementTargets } from "./targets.js";
import { translationResult } from "./translation-result.js";
import type { ManagedNsg, PlacementInventory, PreviousNsg } from "./types.js";

export { resolveCoverage } from "./coverage.js";
export type {
  ManagedNsg,
  NsgRule,
  PlacementInventory,
  InventorySubnet,
  InventoryVnet,
  FrameRule,
  RulePlacement,
  PreviousNsg,
  PackedRule,
  ProjectedUsage,
} from "./types.js";
export { TranslationValidationError, type Finding } from "./limits.js";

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
  const targets = placementTargets(base, inventory);
  return translationResult(base.rules, targets, inventory, previous);
}

export * from "./import/index.js";
