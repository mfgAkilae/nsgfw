import {
  anyService,
  type RuleBase,
  type ServiceObject,
  type Zone,
} from "@nsgfw/model";
import { frame, ranked } from "./frame.js";
import { prefixList } from "./prefixes.js";
import { effectiveOutbound, prepareEgress } from "./egress.js";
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
  PlacementSubnet,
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

/** Translate a validated Rule base with direct IPv4 Zone endpoints and direct Services. */
export function translate(
  base: RuleBase,
  inventory: PlacementInventory,
): ManagedNsg[] {
  const subnets = new Map(
    inventory.subnets?.map((subnet) => [subnet.id.toLowerCase(), subnet]),
  );
  const zones = new Map<string, ZoneRules>();
  for (const stored of base.zones) {
    const subnet = subnets.get(stored.subnetId.toLowerCase());
    const zone = subnet
      ? { ...stored, prefixes: [...subnet.prefixes] }
      : stored;
    zones.set(zone.id, {
      zone,
      prefixes: prefixList([...zone.prefixes, ...zone.settings.extraPrefixes]),
      inbound: [],
      outbound: [],
    });
  }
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
  const facts = prepareEgress(
    base.internalAddressSpace,
    zones.values(),
    inventory,
  );
  return [...zones.values()].map((rules) => {
    const gateway = gateways.has(rules.zone.subnetId.toLowerCase());
    const outbound = effectiveOutbound(
      rules.outbound,
      rules.zone,
      gateway,
      facts,
    );
    const nsg = frame(
      rules.zone,
      rules.prefixes,
      gateway,
      base.internalAddressSpace,
    );
    return {
      ...nsg,
      inbound: [...nsg.inbound, ...ranked(rules.inbound, rules.zone)].sort(
        (a, b) => a.priority - b.priority,
      ),
      outbound: [...nsg.outbound, ...ranked(outbound, rules.zone)].sort(
        (a, b) => a.priority - b.priority,
      ),
    };
  });
}
