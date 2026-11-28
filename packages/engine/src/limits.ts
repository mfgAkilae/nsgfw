import ipaddr from "ipaddr.js";
import data from "./limits.v1.json" with { type: "json" };
import { portRanges } from "./packing.js";
import type { FrameRule, PackedRule, ProjectedUsage } from "./types.js";

export const limitsVersion = data.version;
export type LimitName =
  | "rulesPerNsg"
  | "sourcePrefixes"
  | "destinationPrefixes"
  | "asgsPerNsg"
  | "privateEndpointProduct"
  | "ruleNameLength"
  | ProjectedUsage["limit"];
export interface RuleCount {
  ruleId: string;
  count: number;
}
export type Finding =
  | {
      code: "limit";
      severity: "error" | "warning";
      managedNsgId: string;
      limit: LimitName;
      count: number;
      maximum: number;
      topRules: RuleCount[];
      resourceId?: string;
      ruleName?: string;
    }
  | {
      code: "missingPrivateEndpointInventory";
      severity: "error";
      managedNsgId: string;
      ruleName: string;
      count: number;
      maximum: number;
    }
  | {
      code: "nameCollision" | "invalidName";
      severity: "error";
      managedNsgId: string;
      name: string;
      ruleId: string;
    };

export class TranslationValidationError extends RangeError {
  constructor(readonly findings: readonly Finding[]) {
    super(
      findings
        .filter((f) => f.severity === "error")
        .map((f) => {
          if (f.code === "limit") {
            const top = f.topRules
              .map((r) => `${r.ruleId} (${String(r.count)})`)
              .join(", ");
            return `${f.managedNsgId}: ${String(f.count)} ${f.limit}, limit ${String(f.maximum)}. Most NSG rules: ${top}`;
          }
          if (f.code === "missingPrivateEndpointInventory")
            return `${f.managedNsgId}: ${f.ruleName} has product ${String(f.count)} above ${String(f.maximum)}. Supply pinned private endpoint presence for this subnet.`;
          const problem = f.code === "nameCollision" ? "duplicate" : "invalid";
          return `${f.managedNsgId}: ${problem} NSG rule name ${f.name} for Rule ${f.ruleId}`;
        })
        .join("\n"),
    );
    this.name = "TranslationValidationError";
  }
}

function prefixCount(
  rule: FrameRule | PackedRule,
  side: "source" | "destination",
  asgs: Set<string>,
) {
  if ("sourcePartition" in rule) {
    const [kind] =
      side === "source" ? rule.sourcePartition : rule.destinationPartition;
    if (kind === "tag") return 0;
    if (kind === "asg") {
      for (const id of rule[side]) asgs.add(id.toLowerCase());
      return 0;
    }
    return rule[side].length;
  }
  // Fixed posture rows may also contain service tags (e.g. VirtualNetwork).
  return rule[side].filter(
    (v) => v === "*" || v.includes("/") || ipaddr.isValid(v),
  ).length;
}

export function measureNsg(
  managedNsgId: string,
  rules: readonly (PackedRule | FrameRule)[],
  hasPrivateEndpoint: boolean | undefined,
  projected: readonly ProjectedUsage[] = [],
) {
  const counts = {
    rulesPerNsg: rules.length,
    sourcePrefixes: 0,
    destinationPrefixes: 0,
    asgsPerNsg: 0,
  };
  const findings: Finding[] = [];
  const asgs = new Set<string>();
  const names = new Set<string>();
  const ruleCounts = new Map<string, number>();
  for (const rule of rules) {
    counts.sourcePrefixes += prefixCount(rule, "source", asgs);
    counts.destinationPrefixes += prefixCount(rule, "destination", asgs);
    if (rule.origin.kind === "rule") {
      const id = rule.origin.ruleId;
      ruleCounts.set(id, (ruleCounts.get(id) ?? 0) + 1);
      if (/[^a-z0-9._-]/i.test(rule.name))
        findings.push({
          code: "invalidName",
          severity: "error",
          managedNsgId,
          ruleId: id,
          name: rule.name,
        });
      if (names.has(rule.name.toLowerCase()))
        findings.push({
          code: "nameCollision",
          severity: "error",
          managedNsgId,
          ruleId: id,
          name: rule.name,
        });
    }
    names.add(rule.name.toLowerCase());
  }
  counts.asgsPerNsg = asgs.size;
  const topRules = [...ruleCounts]
    .map(([ruleId, count]) => ({ ruleId, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 3);
  function check(
    limit: LimitName,
    count: number,
    context: { ruleName?: string; resourceId?: string } = {},
  ) {
    const key =
      limit === "sourcePrefixes" || limit === "destinationPrefixes"
        ? "prefixesPerSide"
        : limit;
    const maximum = data.limits[key].value;
    if (count >= maximum * data.warningFraction)
      findings.push({
        code: "limit",
        severity: count > maximum ? "error" : "warning",
        managedNsgId,
        limit,
        count,
        maximum,
        topRules,
        ...context,
      });
  }
  for (const key of Object.keys(counts) as (keyof typeof counts)[])
    check(key, counts[key]);
  for (const rule of rules) {
    if (rule.name.length > data.limits.ruleNameLength.value)
      check("ruleNameLength", rule.name.length, { ruleName: rule.name });
  }
  let maxPrivateEndpointProduct: number | undefined;
  if (hasPrivateEndpoint !== false) {
    if (hasPrivateEndpoint) maxPrivateEndpointProduct = 0;
    for (const rule of rules) {
      const product =
        rule.source.length *
        rule.destination.length *
        portRanges(rule.destinationPorts).length;
      if (hasPrivateEndpoint) {
        maxPrivateEndpointProduct = Math.max(
          maxPrivateEndpointProduct ?? 0,
          product,
        );
        check("privateEndpointProduct", product, { ruleName: rule.name });
      } else if (product > data.limits.privateEndpointProduct.value) {
        findings.push({
          code: "missingPrivateEndpointInventory",
          severity: "error",
          managedNsgId,
          ruleName: rule.name,
          count: product,
          maximum: data.limits.privateEndpointProduct.value,
        });
      }
    }
  }
  for (const fact of projected) {
    if (!Number.isSafeInteger(fact.count) || fact.count < 0)
      throw new RangeError(
        `Invalid projected ${fact.limit} count for ${fact.resourceId}`,
      );
    check(fact.limit, fact.count, { resourceId: fact.resourceId });
  }
  return {
    usage: { managedNsgId, ...counts, maxPrivateEndpointProduct, projected },
    findings,
    ruleCounts,
  };
}
