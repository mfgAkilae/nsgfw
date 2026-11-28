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

export { translate, translateWithDiagnostics } from "./pipeline.js";
export {
  createTranslationSnapshot,
  translateIncremental,
  type TranslationSnapshot,
} from "./incremental.js";
export { previewResources } from "./preview.js";
