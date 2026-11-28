import type { RuleBase, Zone } from "@nsgfw/model";
import { required, resolveCoverage } from "./coverage.js";
import { effectiveOutbound, prepareEgress } from "./egress.js";
import { frame } from "./frame.js";
import { packRule } from "./packing.js";
import { translationResult } from "./translation-result.js";
import type {
  ManagedNsg,
  PackedRule,
  PlacementInventory,
  PreviousNsg,
} from "./types.js";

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

interface ZoneRules {
  zone: Zone;
  prefixes: string[];
  inbound: PackedRule[];
  outbound: PackedRule[];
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
  const zones = new Map<string, ZoneRules>(
    coverage.zones.map((zone) => [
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
    for (const candidate of coverage.candidates(rule)) {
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

  const gateways = new Set(
    inventory.applicationGatewayV2SubnetIds.map((id) => id.toLowerCase()),
  );
  const facts = prepareEgress(
    base.internalAddressSpace,
    zones.values(),
    inventory,
  );
  const targets = [...zones.values()].map((rules) => {
    const gateway = gateways.has(rules.zone.subnetId.toLowerCase());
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
  return translationResult(base.rules, targets, inventory, previous);
}

export {
  evaluateFlow,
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
  type ManagementPort,
  type RuleWarning,
  type WarningSettings,
} from "./rule-warnings.js";
