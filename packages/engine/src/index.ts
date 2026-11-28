import {
  type Rule,
  type RuleBase,
  type ServiceObject,
  type Zone,
} from "@nsgfw/model";
import {
  required,
  resolveCoverage,
  type AddressSide,
  type PlacementCandidate,
} from "./coverage.js";
import { frame, ranked } from "./frame.js";
import { effectiveOutbound, prepareEgress } from "./egress.js";
import type {
  ManagedNsg,
  PlacementInventory,
  RulePlacement,
  ServiceMatch,
} from "./types.js";

export { resolveCoverage } from "./coverage.js";

export type {
  ManagedNsg,
  NsgRule,
  PlacementInventory,
  InventoryVnet,
  InventorySubnet,
  FrameRule,
  RulePlacement,
} from "./types.js";

interface ZoneRules {
  zone: Zone;
  prefixes: string[];
  inbound: RulePlacement[];
  outbound: RulePlacement[];
}

const protocols = {
  tcp: "Tcp",
  udp: "Udp",
  icmp: "Icmp",
  esp: "Esp",
  ah: "Ah",
} as const;

function serviceMatch(service: ServiceObject): ServiceMatch {
  if (service.kind === "anyService")
    return { protocol: "*", destinationPorts: "*" };
  const ports = "ports" in service ? service.ports : undefined;
  return {
    protocol: protocols[service.protocol],
    destinationPorts:
      ports && (ports.from !== 0 || ports.to !== 65535) ? { ...ports } : "*",
  };
}

// Standalone #51 representation until the candidate is handed to #52's packer.
function partitions(side: AddressSide) {
  if (side.any) return [["*"]];
  return [
    ...(side.prefixes.length ? [side.prefixes] : []),
    ...side.serviceTags.map((tag) => [tag]),
  ];
}

function* placements(
  rule: Rule,
  candidate: PlacementCandidate,
): Generator<RulePlacement> {
  for (const service of candidate.services)
    for (const source of partitions(candidate.source))
      for (const destination of partitions(candidate.destination))
        yield {
          ...serviceMatch(service),
          access: rule.action,
          sourcePorts: "*",
          origin: { kind: "rule", ruleId: rule.id },
          source,
          destination,
        };
}

/** Translate a validated IPv4 Rule base against its pinned inventory. */
export function translate(
  base: RuleBase,
  inventory: PlacementInventory,
): ManagedNsg[] {
  const coverage = resolveCoverage(base, inventory);
  const zones = new Map<string, ZoneRules>(
    coverage.zones.map((zone) => [
      zone.id,
      {
        zone,
        prefixes: required(coverage.zonePrefixes, zone.id, "Zone prefixes"),
        inbound: [],
        outbound: [],
      },
    ]),
  );
  for (const rule of base.rules) {
    for (const candidate of coverage.candidates(rule)) {
      const target = required(zones, candidate.zoneId, "placement Zone");
      for (const placement of placements(rule, candidate)) {
        target[candidate.direction].push(placement);
      }
    }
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
