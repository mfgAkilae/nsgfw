import { flowTuple } from "@nsgfw/db";
import {
  evaluateFlow,
  translateDraft,
  TranslationValidationError,
  type DraftInput,
  type EvaluationNsg,
  type SideDecision,
  type TagFact,
} from "@nsgfw/engine";
import type {
  FlowDirection,
  FlowImpact,
  FlowTightening,
  ZoneFlows,
} from "@nsgfw/model";

type Observations = Extract<ZoneFlows, { status: "ready" }>;
const changesByDirection: Record<FlowDirection, readonly FlowTightening[]> = {
  inbound: ["inboundFromVirtualNetwork"],
  outbound: ["strict", "outboundToVirtualNetwork", "outboundToInternet"],
};

// A logged winner requires its own tag memberships and excludes each earlier
// rule's complete match. Use the same first-match conditions in both compilations.
function observedVerdict(
  decision: SideDecision,
  required: readonly TagFact[],
  excluded: readonly (readonly TagFact[])[],
) {
  const key = ({ managedNsgId, address, tag }: TagFact) =>
    JSON.stringify([managedNsgId.toLowerCase(), address, tag]);
  const outcomes = new Set<"allow" | "deny">();
  const prior = excluded.map((match) => match.map(key));
  for (const entry of decision.cases) {
    const facts = new Set([...required, ...entry.when].map(key));
    if (!prior.some((match) => match.every((id) => facts.has(id))))
      outcomes.add(entry.access);
    prior.push(entry.when.map(key));
  }
  return outcomes.size === 1 ? outcomes.values().next().value : undefined;
}

export function flowImpact(
  input: DraftInput,
  zoneId: string,
  direction: FlowDirection,
  observed: Observations,
  committed: EvaluationNsg | null,
): FlowImpact {
  const zone = input.candidate.zones.find((z) => z.id === zoneId);
  if (!zone || !committed || zone.managedNsgId !== committed.managedNsgId)
    return { status: "unavailable" };
  const result: Extract<FlowImpact, { status: "ready" }> = {
    status: "ready",
    changes: {},
    newest: observed.newest,
    filtered: observed.filtered,
    truncated: observed.truncated,
  };
  try {
    const before = translateDraft(input).snapshot;
    const current = before.nsgs.find((n) => n.zoneId === zoneId);
    if (!current) return { status: "unavailable" };
    const facts = {
      scopes: [{ managedNsgId: zone.managedNsgId, vnetId: zone.vnetId }],
      vnets: before.inventory.vnets,
    };
    for (const change of changesByDirection[direction]) {
      const settings = structuredClone(zone.settings);
      if (change === "strict") {
        if (settings.egressPosture === "strict") continue;
        settings.egressPosture = "strict";
      } else {
        if (!settings.inheritedDefaults[change]) continue;
        settings.inheritedDefaults[change] = false;
      }
      const after = translateDraft({
        ...input,
        candidate: {
          ...input.candidate,
          zones: input.candidate.zones.map((z) =>
            z === zone ? { ...z, settings } : z,
          ),
        },
      }).snapshot.nsgs.find((n) => n.zoneId === zoneId);
      if (!after) return { status: "unavailable" };
      const rows = [];
      let uncertain = 0;
      for (const row of observed.rows) {
        if (!row.allowed || row.layer !== null || row.decider.kind === "layer")
          continue;
        if (row.decider.kind === "unknown") {
          uncertain++;
          continue;
        }
        const element = change === "strict" ? "egressAllow" : change;
        if (row.decider.kind !== "default" || row.decider.element !== element)
          continue;
        const flow = flowTuple(row);
        if (!flow) {
          uncertain++;
          continue;
        }
        const side = direction === "inbound" ? "destination" : "source";
        const path = {
          ...flow,
          [side]: { ...flow[side], managedNsgId: zone.managedNsgId },
        };
        try {
          const historical = evaluateFlow([committed], path, facts)[direction];
          const observedIndex =
            historical?.cases.findIndex(
              (c) =>
                c.origin.kind === "system" &&
                c.origin.element === element &&
                c.access === "allow",
            ) ?? -1;
          const winner = historical?.cases[observedIndex];
          const old = evaluateFlow([current], path, facts)[direction];
          const next = evaluateFlow([after], path, facts)[direction];
          if (!historical || !winner || !old || !next) {
            uncertain++;
            continue;
          }
          const excluded = historical.cases
            .slice(0, observedIndex)
            .map((c) => c.when);
          const was = observedVerdict(old, winner.when, excluded);
          const would = observedVerdict(next, winner.when, excluded);
          if (was === "allow" && would === "deny") rows.push(row);
          else if (was !== "deny" && would !== "allow") uncertain++;
        } catch (error) {
          if (!(error instanceof RangeError)) throw error;
          // Logged tuples do not establish membership of a compiled ASG.
          uncertain++;
        }
      }
      const allowIds = (nsg: typeof current) =>
        new Set(
          nsg.outbound.flatMap((r) =>
            r.access === "allow" && r.origin.kind === "rule"
              ? [r.origin.ruleId]
              : [],
          ),
        );
      result.changes[change] = { rows, uncertain };
      if (change === "strict") {
        const oldAllows = allowIds(current);
        result.changes[change].allowRules = [...allowIds(after)].filter(
          (id) => !oldAllows.has(id),
        ).length;
      }
    }
    return result;
  } catch (error) {
    if (!(error instanceof TranslationValidationError)) throw error;
    return { status: "unavailable" };
  }
}
