export { resolveCoverage } from "./coverage.js";
export { readableRules } from "./read-coverage.js";
export { addressRange, addressUnion, firstOverlap } from "./prefixes.js";
export { policyDeltas } from "./flow-space.js";
export { armSecurityRules } from "./arm-rules.js";
export { placementOverlap } from "./import/intersection.js";
export { filtersPrivateEndpoints } from "./private-endpoints.js";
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
  engineVersion,
  createTranslationSnapshot,
  translateIncremental,
  type TranslationSnapshot,
} from "./incremental.js";
export { previewResources } from "./preview.js";
export {
  addressList,
  expandPreviewNsgs,
  storedPreview,
  visibleAddressLists,
  type AddressList,
  type PreviewRow,
} from "./preview-lists.js";
export * from "./write-plan.js";
export * from "./draft-preview.js";

export {
  azureDefaults,
  evaluateFlow,
  vnetSpaces,
  type Flow,
  type FlowEndpoint,
  type EvaluationFacts,
  type EvaluationNsg,
  type EvaluationRow,
  type FlowDecision,
  type SideDecision,
  type SideVerdict,
  type DecisionCase,
  type TagFact,
} from "./evaluate.js";
export {
  ruleWarnings,
  defaultWarningSettings,
  type ManagementPort,
  type RuleWarning,
  type WarningSettings,
} from "./rule-warnings.js";

export * from "./import/index.js";
export * from "./import/snapshot.js";
export { evaluateToolPaths, expiryPathHold } from "./expiry-paths.js";

export { extraPrefixWarnings } from "./extra-prefix-warnings.js";

export {
  securityLayerWarnings,
  type SecurityLayerWarning,
} from "./security-layer-warnings.js";

export {
  managedAsgBoundaryMembers,
  managedAsgWriteDependencies,
  type ManagedAsgBoundaryMember,
} from "./managed-asg-dependencies.js";
export {
  planMemberSteps,
  memberCombinationLimit,
  MemberStepError,
  type ManagedAsgState,
  type MemberAtom,
  type MemberFlowChange,
  type MemberStepFlow,
  type MemberStepPlan,
  type MemberStepWrite,
  type NicMembership,
} from "./member-steps.js";
export {
  memberStepFailure,
  memberStepStates,
  membershipIn,
  targetMembership,
  type MemberNic,
  type MemberState,
} from "./member-state.js";
export { managedAsgs } from "./managed-asg.js";
