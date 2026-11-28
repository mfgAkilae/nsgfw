import {
  anyService,
  type RuleBase,
  type ServiceObject,
  type Zone,
} from "@nsgfw/model";
import { frame } from "./frame.js";
import { inside, internalRanges, overlap, prefixList } from "./prefixes.js";
import type {
  ManagedNsg,
  PlacementInventory,
  RulePlacement,
  ServiceMatch,
} from "./types.js";

export type {
  ManagedNsg,
  NsgRule,
  PlacementInventory,
  FrameRule,
  RulePlacement,
} from "./types.js";

interface ZoneRules {
  zone: Zone;
  prefixes: string[];
  inbound: RulePlacement[];
  outbound: RulePlacement[];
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

const protocols = {
  tcp: "Tcp",
  udp: "Udp",
  icmp: "Icmp",
  esp: "Esp",
  ah: "Ah",
} as const;

function selectService(
  ids: readonly string[],
  services: Map<string, ServiceObject>,
): ServiceMatch {
  if (ids.includes(anyService.id))
    return { protocol: "*", destinationPorts: "*" };
  const [id] = ids;
  if (!id || ids.some((other) => other !== id))
    throw new RangeError(
      "Zone placement requires one Service until protocol packing is available",
    );
  const service = services.get(id);
  if (service?.kind !== "service")
    throw new RangeError(`Expected a direct Service: ${id}`);
  const ports = "ports" in service ? service.ports : undefined;
  return {
    protocol: protocols[service.protocol],
    destinationPorts:
      ports && (ports.from !== 0 || ports.to !== 65535) ? { ...ports } : "*",
  };
}

function servicesOverlap(a: ServiceMatch, b: ServiceMatch) {
  if (a.protocol !== "*" && b.protocol !== "*" && a.protocol !== b.protocol)
    return false;
  const left = a.destinationPorts;
  const right = b.destinationPorts;
  return (
    left === "*" ||
    right === "*" ||
    (left.from <= right.to && right.from <= left.to)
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
  const denies: RulePlacement[] = [];
  const kept: RulePlacement[] = [];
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
): ManagedNsg[] {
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
    const from = prefixList(sources.flatMap((z) => z.prefixes));
    const to = prefixList(destinations.flatMap((z) => z.prefixes));
    const match = {
      ...selectService(rule.service, services),
      access: rule.action,
      sourcePorts: "*" as const,
      origin: { kind: "rule" as const, ruleId: rule.id },
    };
    for (const source of sources)
      source.outbound.push({
        ...match,
        source: source.prefixes,
        destination: to,
      });
    for (const destination of destinations)
      destination.inbound.push({
        ...match,
        source: from,
        destination: destination.prefixes,
      });
  }

  const gateways = new Set(
    inventory.applicationGatewayV2SubnetIds.map((id) => id.toLowerCase()),
  );
  const internal = internalRanges(base.internalAddressSpace);
  return [...zones.values()].map((rules) => {
    const gateway = gateways.has(rules.zone.subnetId.toLowerCase());
    const outbound = effectiveOutbound(
      rules,
      gateway,
      internal,
      inventory.outsideZonePrefixes,
    );
    return frame(
      rules.zone,
      rules.prefixes,
      gateway,
      base.internalAddressSpace,
      rules.inbound,
      outbound,
    );
  });
}
