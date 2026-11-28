import type { Rule } from "@nsgfw/model";
import {
  limitsVersion,
  measureNsg,
  TranslationValidationError,
  type Finding,
} from "./limits.js";
import type { frame } from "./frame.js";
import { rankRules } from "./priorities.js";
import type {
  ManagedNsg,
  PackedRule,
  PlacementInventory,
  PreviousNsg,
} from "./types.js";

interface Target {
  fixed: ReturnType<typeof frame>;
  subnetId: string;
  inbound: PackedRule[];
  outbound: PackedRule[];
}

export function translationResult(
  rules: readonly Rule[],
  targets: readonly Target[],
  inventory: PlacementInventory,
  previous: readonly PreviousNsg[],
) {
  const stored = new Map(
    previous.map((nsg) => [nsg.managedNsgId.toLowerCase(), nsg]),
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
  const ruleCosts = new Map(
    rules.map((r) => [
      r.id,
      { ruleId: r.id, managedNsgCount: 0, nsgRuleCount: 0 },
    ]),
  );
  const usage: ReturnType<typeof measureNsg>["usage"][] = [];
  const findings: Finding[] = [];
  const nsgs: ManagedNsg[] = [];
  for (const { fixed, subnetId, inbound, outbound } of targets) {
    const id = fixed.managedNsgId.toLowerCase();
    const measured = measureNsg(
      fixed.managedNsgId,
      [...fixed.inbound, ...inbound, ...outbound, ...fixed.outbound],
      pePresence.get(subnetId.toLowerCase()) ??
        (inventory.privateEndpointSubnetIds === undefined ? undefined : false),
      inventory.projectedUsage?.filter(
        (u) => u.managedNsgId.toLowerCase() === id,
      ),
    );
    usage.push(measured.usage);
    for (const finding of measured.findings) findings.push(finding);
    for (const [ruleId, count] of measured.ruleCounts) {
      const cost = ruleCosts.get(ruleId);
      if (cost) {
        cost.managedNsgCount++;
        cost.nsgRuleCount += count;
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
