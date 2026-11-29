import { flowTuple } from "@nsgfw/db";
import {
  evaluateFlow,
  vnetSpaces,
  translateDraft,
  TranslationValidationError,
  type DraftInput,
  type EvaluationNsg,
  type EvaluationFacts,
  type SideDecision,
  type TagFact,
} from "@nsgfw/engine";
import { zoneSchema } from "@nsgfw/model";
import type {
  FlowDirection,
  FlowImpact,
  FlowTightening,
  ZoneFlows,
  ZoneSettings,
  FlowImpactResult,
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
  committedFacts: EvaluationFacts,
  selected?: ZoneSettings,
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
    const topologyMatches =
      JSON.stringify(vnetSpaces(zone.managedNsgId, committedFacts).sort()) ===
      JSON.stringify(vnetSpaces(zone.managedNsgId, facts).sort());
    const side = direction === "inbound" ? "destination" : "source";
    type ObservedRow = Observations["rows"][number];
    type Evidence =
      | { row: ObservedRow }
      | {
          row: ObservedRow;
          path: Parameters<typeof evaluateFlow>[1];
          required: readonly TagFact[];
          excluded: readonly (readonly TagFact[])[];
          was: "allow" | "deny" | undefined;
        };
    const evidence = observed.rows.flatMap<Evidence>((row) => {
      if (row.layer !== null || row.decider.kind === "layer") return [];
      const flow = flowTuple(row);
      if (
        !topologyMatches ||
        !flow ||
        row.decider.kind === "unknown" ||
        !(direction === "inbound" ? row.destinationHere : row.sourceHere)
      )
        return [{ row }];
      const path = {
        ...flow,
        [side]: { ...flow[side], managedNsgId: zone.managedNsgId },
      };
      try {
        const historical = evaluateFlow([committed], path, committedFacts)[
          direction
        ];
        const name = row.aclRule.toLowerCase();
        const index =
          historical?.cases.findIndex(
            (c) =>
              c.access === (row.allowed ? "allow" : "deny") &&
              (name === c.name.toLowerCase() ||
                name ===
                  (c.origin.kind === "azureDefault"
                    ? "defaultrule_"
                    : "userrule_") +
                    c.name.toLowerCase()),
          ) ?? -1;
        const winner = historical?.cases[index];
        const prior = historical?.cases.slice(0, index);
        const old = evaluateFlow([current], path, facts)[direction];
        if (!winner || !prior || !old) return [{ row }];
        const excluded = prior.map((c) => c.when);
        const was = observedVerdict(old, winner.when, excluded);
        return [{ row, path, required: winner.when, excluded, was }];
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        return [{ row }];
      }
    });

    const compare = (settings: ZoneSettings): FlowImpactResult | undefined => {
      const pinned = before.inventory.subnets?.find(
        (s) => s.id.toLowerCase() === zone.subnetId.toLowerCase(),
      );
      if (
        !zoneSchema.safeParse({ ...zone, settings }).success ||
        (pinned &&
          !zoneSchema.safeParse({
            ...zone,
            settings,
            prefixes: pinned.prefixes,
          }).success)
      )
        return;

      const after = translateDraft({
        ...input,
        candidate: {
          ...input.candidate,
          zones: input.candidate.zones.map((z) =>
            z === zone ? { ...z, settings } : z,
          ),
        },
      }).snapshot.nsgs.find((n) => n.zoneId === zoneId);
      if (!after) return;
      const impact: FlowImpactResult = { rows: [], uncertain: 0 };
      for (const item of evidence) {
        if (!("path" in item)) {
          impact.uncertain++;
          continue;
        }
        if (item.was === "deny") continue;
        try {
          const next = evaluateFlow([after], item.path, facts)[direction];
          const would =
            next && observedVerdict(next, item.required, item.excluded);
          if (item.was === "allow" && would === "deny")
            impact.rows.push(item.row);
          else if (would !== "allow") impact.uncertain++;
        } catch (error) {
          if (!(error instanceof RangeError)) throw error;
          impact.uncertain++;
        }
      }
      if (
        direction === "outbound" &&
        zone.settings.egressPosture !== "strict" &&
        settings.egressPosture === "strict"
      ) {
        const allowIds = (nsg: typeof after) =>
          new Set(
            nsg.outbound.flatMap((r) =>
              r.access === "allow" && r.origin.kind === "rule"
                ? [r.origin.ruleId]
                : [],
            ),
          );
        const oldAllows = allowIds(current);
        impact.allowRules = [...allowIds(after)].filter(
          (id) => !oldAllows.has(id),
        ).length;
      }
      return impact;
    };

    if (selected) {
      const impact = compare(selected);
      return impact
        ? { ...result, selected: impact }
        : { status: "unavailable" };
    }
    for (const change of changesByDirection[direction]) {
      const settings = structuredClone(zone.settings);
      if (change === "strict") {
        if (settings.egressPosture === "strict") continue;
        settings.egressPosture = "strict";
      } else {
        if (!settings.inheritedDefaults[change]) continue;
        settings.inheritedDefaults[change] = false;
      }
      const impact = compare(settings);
      if (!impact) return { status: "unavailable" };
      result.changes[change] = impact;
    }
    return result;
  } catch (error) {
    if (!(error instanceof TranslationValidationError)) throw error;
    return { status: "unavailable" };
  }
}
