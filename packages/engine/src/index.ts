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
import { frame } from "./frame.js";
import {
  inside,
  internalRanges,
  overlap,
  intersectPrefixes,
} from "./prefixes.js";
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

function known(side: readonly string[]) {
  // A placement side is homogeneous: a prefix list, a single tag or any.
  return /^\d/.test(side[0] ?? "");
}

function sidesOverlap(a: readonly string[], b: readonly string[]) {
  return !known(a) || !known(b) || overlap(a, b);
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
  inboundDenyRanges: Map<string, ReturnType<typeof internalRanges>>,
) {
  if (gateway) return rules.outbound.filter((rule) => rule.access === "allow");
  if (rules.zone.settings.egressPosture === "strict") return rules.outbound;

  const denies: RulePlacement[] = [];
  const kept: RulePlacement[] = [];
  for (const rule of rules.outbound.toReversed()) {
    if (rule.access === "deny") {
      if (
        known(rule.destination) &&
        inside(
          rule.destination,
          inboundDenyRanges.get(rule.origin.ruleId) ?? [],
        ) &&
        !overlap(rule.destination, outsideZonePrefixes)
      )
        continue;
      denies.push(rule);
    } else if (
      known(rule.destination) &&
      inside(rule.destination, internal) &&
      !denies.some(
        (deny) =>
          servicesOverlap(rule, deny) &&
          sidesOverlap(rule.source, deny.source) &&
          sidesOverlap(rule.destination, deny.destination),
      )
    ) {
      continue;
    }
    kept.push(rule);
  }
  return kept.reverse();
}

/** Translate a validated IPv4 Rule base against its pinned inventory. */
export function translate(
  base: RuleBase,
  inventory: PlacementInventory,
): ManagedNsg[] {
  const coverage = resolveCoverage(base, inventory);
  const zones = new Map<string, ZoneRules>(
    base.zones.map((zone) => [
      zone.id,
      {
        zone,
        prefixes: required(coverage.zonePrefixes, zone.id, "Zone prefixes"),
        inbound: [],
        outbound: [],
      },
    ]),
  );
  const inboundDenyRanges = new Map<
    string,
    ReturnType<typeof internalRanges>
  >();
  for (const rule of base.rules) {
    const deniedInside: string[] = [];
    for (const candidate of coverage.candidates(rule)) {
      const target = required(zones, candidate.zoneId, "placement Zone");
      for (const placement of placements(rule, candidate))
        target[candidate.direction].push(placement);
      if (rule.action === "deny" && candidate.direction === "inbound") {
        // Only addresses actually matched by the deny on the destination NSG.
        const covered = candidate.destination.any
          ? target.prefixes
          : intersectPrefixes(target.prefixes, candidate.destination.prefixes);
        for (const prefix of covered) deniedInside.push(prefix);
      }
    }
    if (deniedInside.length)
      inboundDenyRanges.set(rule.id, internalRanges(deniedInside));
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
      coverage.outsideZonePrefixes,
      inboundDenyRanges,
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
