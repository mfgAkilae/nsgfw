import type { RuleBase } from "@nsgfw/model";
import { placementTargets } from "../targets.js";
import type { PlacementInventory } from "../types.js";
import type { legacyPolicy } from "./legacy.js";
import { intersectRows } from "./intersection.js";
import type { CycleBreak } from "./merge.js";
import type { ImportNote, ImportResult, ZoneImport } from "./types.js";
import { predicate, winningWitness } from "./witness.js";

export function changedFlows(
  base: RuleBase,
  inventory: PlacementInventory,
  snapshots: readonly ZoneImport[],
  policies: Map<string, ReturnType<typeof legacyPolicy>>,
  existing: Set<string>,
  provenance: ImportResult["provenance"],
  cycles: CycleBreak[],
  notes: ImportNote[],
) {
  if (!existing.size && !cycles.length) return;
  const origins = new Map(provenance.map((p) => [p.ruleId, p.origin]));
  const nsgIds = new Map(snapshots.map((s) => [s.zoneId, s.nsg?.id ?? null]));
  for (const target of placementTargets(base, inventory).targets) {
    const { zoneId, managedNsgId } = target.fixed;
    const policy = policies.get(zoneId);
    if (!policy) continue;
    for (const direction of ["inbound", "outbound"] as const) {
      const before = policy[direction];
      // Platform exceptions precede every user Rule. The remaining posture
      // elements follow them, so they cannot hide a winning existing Rule.
      const higher = target.fixed[direction]
        .filter((r) => r.origin.element === "platformException")
        .map(predicate);
      const reported = new Set<string>();
      for (const after of target[direction]) {
        const ruleId = after.origin.ruleId;
        const match = predicate(after);
        const breaks = cycles.filter((c) => c.denyRuleId === ruleId);
        if (existing.has(ruleId) || breaks.length)
          for (const [i, old] of before.entries()) {
            if (after.access === old.row.access) continue;
            // The swapped deny can also land on the NSG of another onboarded
            // Zone and close a flow that Zone's legacy NSG allowed there.
            const cycle = breaks.find((c) => {
              const allow = origins.get(c.allowRuleId);
              if (!allow || old.origin.kind !== "custom") return false;
              return allow.zoneId === zoneId && allow.direction === direction
                ? allow.nsgRuleId === old.row.id
                : true;
            });
            if (!cycle && !existing.has(ruleId)) continue;
            const key = JSON.stringify([ruleId, old.origin]);
            if (reported.has(key)) continue;
            const witness = winningWitness(
              [old.match, match],
              [...higher, ...before.slice(0, i).map((r) => r.match)],
              policy.scope,
              policy.local,
              direction === "inbound",
            );
            if (!witness) continue;
            reported.add(key);
            if (cycle) {
              const origin = origins.get(cycle.allowRuleId);
              if (!origin) throw new Error("Missing cycle provenance");
              const intersection = intersectRows(
                old.row,
                after,
                policy.own,
                direction === "inbound",
              );
              if (!intersection)
                throw new Error("Missing selectors for witnessed cycle");
              notes.push({
                code: "cycleClosure",
                severity: "warning",
                intersection,
                ...cycle,
                zoneId,
                nsgId: nsgIds.get(zoneId) ?? origin.nsgId,
                direction,
                witness,
              });
            } else
              notes.push({
                ...(after.access === "allow"
                  ? ({
                      code: "existingRuleOpens",
                      severity: "warning",
                    } as const)
                  : ({
                      code: "existingRuleCloses",
                      severity: "info",
                    } as const)),
                zoneId,
                nsgId: nsgIds.get(zoneId) ?? null,
                managedNsgId,
                direction,
                existingRuleId: ruleId,
                previous: old.origin,
                witness,
              });
          }
        higher.push(match);
      }
    }
  }
}
