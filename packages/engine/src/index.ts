import { anyService, type RuleBase, type Zone } from "@nsgfw/model";
import { packRule, portRanges } from "./packing.js";
import { translationResult } from "./translation-result.js";
import { frame } from "./frame.js";
import { inside, internalRanges, overlap, prefixList } from "./prefixes.js";
import type {
  ManagedNsg,
  PlacementInventory,
  PackedRule,
  PreviousNsg,
  ServiceMatch,
} from "./types.js";

export type {
  ManagedNsg,
  NsgRule,
  PlacementInventory,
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

function selectedZones(
  ids: readonly string[],
  zones: Map<string, ZoneRules>,
): ZoneRules[] {
  return [...new Set(ids)].map((id) => {
    const target = zones.get(id);
    if (!target)
      throw new RangeError(`Zone placement requires a Zone reference: ${id}`);
    return target;
  });
}

function servicesOverlap(a: ServiceMatch, b: ServiceMatch) {
  if (a.protocol !== "*" && b.protocol !== "*" && a.protocol !== b.protocol)
    return false;
  return portRanges(a.destinationPorts).some((left) =>
    portRanges(b.destinationPorts).some(
      (right) => left.from <= right.to && right.from <= left.to,
    ),
  );
}

function effectiveOutbound(
  rules: ZoneRules,
  gateway: boolean,
  internal: ReturnType<typeof internalRanges>,
  outsideZonePrefixes: readonly string[],
) {
  if (gateway) return rules.outbound.filter((rule) => rule.access === "allow");
  if (rules.zone.settings.egressPosture === "strict") return rules.outbound;

  // Every destination is a directly selected Zone. Its inbound deny suffices
  // unless the same prefix reaches an unmanaged subnet or an unfiltered endpoint.
  // Every candidate here has precisely this Zone as its own (source) side.
  const denies: PackedRule[] = [];
  const kept: PackedRule[] = [];
  for (const rule of rules.outbound.toReversed()) {
    if (rule.access === "deny") {
      if (!overlap(rule.destination, outsideZonePrefixes)) continue;
      denies.push(rule);
    } else if (
      inside(rule.destination, internal) &&
      !denies.some(
        (deny) =>
          servicesOverlap(rule, deny) &&
          overlap(rule.destination, deny.destination),
      )
    ) {
      continue;
    }
    kept.push(rule);
  }
  return kept.reverse();
}

/** Translate a validated Rule base with direct IPv4 Zone endpoints and direct Services. */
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
  const zones = new Map<string, ZoneRules>(
    base.zones.map((zone) => [
      zone.id,
      {
        zone,
        prefixes: prefixList([
          ...zone.prefixes,
          ...zone.settings.extraPrefixes,
        ]),
        inbound: [],
        outbound: [],
      },
    ]),
  );
  const services = new Map(base.services.map((s) => [s.id, s]));
  for (const rule of base.rules) {
    if (!rule.enabled) continue;
    const sources = selectedZones(rule.source, zones);
    const destinations = selectedZones(rule.destination, zones);
    const side = (prefixes: readonly string[]) => ({
      prefixes,
      serviceTags: [],
      any: false,
    });
    const from = side(sources.flatMap((z) => z.prefixes));
    const to = side(destinations.flatMap((z) => z.prefixes));
    const selected = rule.service.includes(anyService.id)
      ? [anyService]
      : [...new Set(rule.service)].map((id) => {
          const service = services.get(id);
          if (!service)
            throw new RangeError(`Expected a direct Service: ${id}`);
          return service;
        });
    for (const source of sources) {
      for (const entry of packRule(
        rule,
        "outbound",
        side(source.prefixes),
        to,
        selected,
      ))
        source.outbound.push(entry);
    }
    for (const destination of destinations) {
      for (const entry of packRule(
        rule,
        "inbound",
        from,
        side(destination.prefixes),
        selected,
      ))
        destination.inbound.push(entry);
    }
  }

  const gateways = new Set(
    inventory.applicationGatewayV2SubnetIds.map((id) => id.toLowerCase()),
  );
  const internal = internalRanges(base.internalAddressSpace);
  const targets = [...zones.values()].map((rules) => {
    const gateway = gateways.has(rules.zone.subnetId.toLowerCase());
    const outbound = effectiveOutbound(
      rules,
      gateway,
      internal,
      inventory.outsideZonePrefixes,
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
