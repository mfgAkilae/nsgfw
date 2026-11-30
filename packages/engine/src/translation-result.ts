import type { Rule } from "@nsgfw/model";
import {
  limitsVersion,
  measureNsg,
  TranslationValidationError,
  type Finding,
} from "./limits.js";
import type { frame } from "./frame.js";
import { rankRules } from "./priorities.js";
import type { RuleCost } from "./rule-warnings.js";
import type {
  ManagedNsg,
  PackedRule,
  PlacementInventory,
  ProjectedUsage,
  PreviousNsg,
} from "./types.js";

interface Target {
  fixed: ReturnType<typeof frame>;
  subnetId: string;
  dualStack: boolean;
  inbound: PackedRule[];
  outbound: PackedRule[];
}

export function targetInventory(inventory: PlacementInventory) {
  const gateways = new Set(
    inventory.applicationGatewayV2SubnetIds.map((id) => id.toLowerCase()),
  );
  const pePresence = new Map<string, boolean>();
  for (const subnet of inventory.subnets ?? []) {
    if (subnet.privateEndpointIps !== undefined)
      pePresence.set(
        subnet.id.toLowerCase(),
        subnet.privateEndpointIps.length > 0,
      );
  }
  for (const id of inventory.privateEndpointSubnetIds ?? [])
    pePresence.set(id.toLowerCase(), true);
  const unsupported = new Set(
    inventory.subnets
      ?.filter((s) => s.asgUnsupported)
      .map((s) => s.id.toLowerCase()),
  );
  const projected = new Map<string, ProjectedUsage[]>();
  for (const usage of inventory.projectedUsage ?? []) {
    const id = usage.managedNsgId.toLowerCase();
    const records = projected.get(id) ?? [];
    records.push(usage);
    projected.set(id, records);
  }
  return (zone: { subnetId: string; managedNsgId: string }) => {
    const subnet = zone.subnetId.toLowerCase();
    return {
      gateway: gateways.has(subnet),
      asgUnsupported: unsupported.has(subnet),
      hasPrivateEndpoint:
        pePresence.get(subnet) ??
        (inventory.privateEndpointSubnetIds === undefined ? undefined : false),
      projected: projected.get(zone.managedNsgId.toLowerCase()) ?? [],
    };
  };
}

export function translationResult(
  rules: readonly Rule[],
  targets: readonly Target[],
  localFacts: ReturnType<typeof targetInventory>,
  previous: readonly PreviousNsg[],
) {
  const stored = new Map(
    previous.map((nsg) => [nsg.managedNsgId.toLowerCase(), nsg]),
  );
  const ruleCosts = new Map<string, RuleCost>(
    rules.map((r) => [
      r.id,
      { ruleId: r.id, managedNsgCount: 0, nsgRuleCount: 0 },
    ]),
  );
  const usage: ReturnType<typeof measureNsg>["usage"][] = [];
  const findings: Finding[] = [];
  const nsgs: ManagedNsg[] = [];
  for (const { fixed, subnetId, dualStack, inbound, outbound } of targets) {
    const id = fixed.managedNsgId.toLowerCase();
    const facts = localFacts({ managedNsgId: fixed.managedNsgId, subnetId });
    const measured = measureNsg(
      fixed.managedNsgId,
      [...fixed.inbound, ...inbound, ...outbound, ...fixed.outbound],
      facts.hasPrivateEndpoint,
      facts.projected,
    );
    usage.push(measured.usage);
    for (const finding of measured.findings) findings.push(finding);
    for (const [ruleId, count] of measured.ruleCounts) {
      const cost = ruleCosts.get(ruleId);
      if (cost) {
        cost.managedNsgCount++;
        cost.nsgRuleCount += count;
        if (dualStack) cost.hasDualStackPlacement = true;
      }
    }
    if (measured.findings.some((f) => f.severity === "error")) continue;
    const prior = stored.get(id);
    const byPriority = (a: { priority: number }, b: { priority: number }) =>
      a.priority - b.priority;
    nsgs.push({
      ...fixed,
      inbound: [
        ...fixed.inbound,
        ...rankRules(inbound, prior?.inbound ?? []),
      ].sort(byPriority),
      outbound: [
        ...fixed.outbound,
        ...rankRules(outbound, prior?.outbound ?? []),
      ].sort(byPriority),
    });
  }
  if (findings.some((f) => f.severity === "error"))
    throw new TranslationValidationError(findings);
  return {
    nsgs,
    usage,
    findings,
    ruleCosts: [...ruleCosts.values()],
    limitsVersion,
  };
}
