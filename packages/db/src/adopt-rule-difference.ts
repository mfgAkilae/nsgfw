import { isDeepStrictEqual } from "node:util";
import type { ManagedNsg } from "@nsgfw/engine";
import type { Rule } from "@nsgfw/model";
import type { DriftDifference } from "@nsgfw/model/deployments";

// Only change a source Rule when the complete translation of that Rule is
// represented by this finding. A packed sibling may otherwise lose traffic.
export function sourceRuleForDifference(
  nsgs: readonly ManagedNsg[],
  resourceId: string,
  difference: DriftDifference,
  rules: readonly Rule[],
) {
  const field = difference.field;
  if (!field.startsWith("securityRules/")) return;
  const name = field.slice("securityRules/".length);
  const placements = nsgs.flatMap((nsg) =>
    [...nsg.inbound, ...nsg.outbound].map((row) => ({ nsg, row })),
  );
  const origin = placements.find(
    ({ nsg, row }) =>
      nsg.managedNsgId.toLowerCase() === resourceId &&
      row.name.toLowerCase() === name,
  )?.row.origin;
  if (
    origin?.kind !== "rule" ||
    placements.filter(
      ({ row }) =>
        row.origin.kind === "rule" && row.origin.ruleId === origin.ruleId,
    ).length !== 1
  )
    return;
  const rule = rules.find((item) => item.id === origin.ruleId);
  if (!rule?.enabled || difference.deployed === "null") return;
  return rule;
}
export function simpleRuleEdit(rule: Rule, difference: DriftDifference) {
  if (difference.azure === "null") return { ...rule, enabled: false };
  const before = JSON.parse(difference.deployed) as Record<string, unknown>;
  const after = JSON.parse(difference.azure) as Record<string, unknown>;
  const action = after.access;
  if (
    (action === "allow" || action === "deny") &&
    before.access === rule.action &&
    action !== rule.action &&
    isDeepStrictEqual({ ...before, access: action }, after)
  )
    return { ...rule, action } satisfies Rule;
}
