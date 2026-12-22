import type { Zone } from "@nsgfw/model";
import ipaddr from "ipaddr.js";
import {
  addressRange,
  addressUnion,
  coveredBy,
  firstOverlap,
  rangeReader,
  zoneRangeIndex,
  overlaps,
  type AddressRange,
} from "./prefixes.js";
import { filtersPrivateEndpoints } from "./private-endpoints.js";
import type { PlacementInventory, RulePlacement } from "./types.js";

type PortRange = { from: number; to: number };
type PlacedRow = Omit<RulePlacement, "destinationPorts"> & {
  destinationPorts: "*" | PortRange | readonly PortRange[];
};

interface ZonePlacements {
  zone: Zone;
  prefixes: readonly string[];
  inbound: readonly PlacedRow[];
}

function isAddress(value: string): boolean {
  return value.includes("/")
    ? ipaddr.isValidCIDR(value)
    : ipaddr.isValid(value);
}

// Own-side pruning can place different parts of the same Rule on different
// destination Zones. Index the deny destinations actually written to each NSG.
function inboundDestinations(rows: readonly PlacedRow[]) {
  const prefixesByRule = new Map<string, Set<string>>();
  for (const row of rows) {
    if (row.access !== "deny") continue;
    const id = row.origin.ruleId;
    const prefixes = prefixesByRule.get(id) ?? new Set<string>();
    for (const value of row.destination) prefixes.add(value);
    prefixesByRule.set(id, prefixes);
  }
  return new Map(
    Array.from(prefixesByRule, ([id, prefixes]) => [
      id,
      prefixes.has("*")
        ? ("*" as const)
        : addressUnion([...prefixes].filter(isAddress)),
    ]),
  );
}

export function outsidePrefixes(
  zones: readonly Zone[],
  inventory: PlacementInventory,
) {
  const outside = new Set(inventory.outsideZonePrefixes);
  const zonesBySubnet = new Map(
    zones.map((z) => [z.subnetId.toLowerCase(), z]),
  );
  const endpointSubnets = new Set(
    inventory.privateEndpointSubnetIds?.map((id) => id.toLowerCase()),
  );
  for (const subnet of inventory.subnets ?? []) {
    const id = subnet.id.toLowerCase();
    if (!zonesBySubnet.has(id)) {
      for (const prefix of subnet.prefixes) outside.add(prefix);
    } else if (!filtersPrivateEndpoints(subnet)) {
      if (subnet.privateEndpointIps?.length) {
        for (const ip of subnet.privateEndpointIps) outside.add(ip);
      } else if (endpointSubnets.has(id)) {
        for (const prefix of subnet.prefixes) outside.add(prefix);
      }
    }
    endpointSubnets.delete(id);
  }
  // With presence alone, the endpoint might be anywhere in the subnet.
  for (const id of endpointSubnets) {
    for (const prefix of zonesBySubnet.get(id)?.prefixes ?? [])
      outside.add(prefix);
  }

  return outside;
}

export function zoneSpace(
  prefixes: ReadonlyMap<string, readonly string[]>,
  outside: Iterable<string>,
  read = rangeReader(),
  intersections = zoneRangeIndex(prefixes, read),
) {
  return {
    outside: addressUnion(outside, read),
    managed: addressUnion(Array.from(prefixes.values()).flat(), read),
    intersections,
  };
}

export function prepareEgress(
  internalAddressSpace: readonly string[],
  placements: Iterable<ZonePlacements>,
  inventory: PlacementInventory,
  getSpace?: () => ReturnType<typeof zoneSpace>,
) {
  const zones = Array.from(placements);
  const rows = new Map(zones.map((z) => [z.zone.id, z]));
  const cache = new Map<string, ReturnType<typeof inboundDestinations>>();
  let space: ReturnType<typeof zoneSpace> | undefined;
  return {
    internal: addressUnion(internalAddressSpace),
    get space() {
      return (space ??= getSpace
        ? getSpace()
        : zoneSpace(
            new Map(zones.map((z) => [z.zone.id, z.prefixes])),
            outsidePrefixes(
              zones.map((z) => z.zone),
              inventory,
            ),
          ));
    },
    inbound(zoneId: string, ruleId: string) {
      let index = cache.get(zoneId);
      if (!index) {
        index = inboundDestinations(rows.get(zoneId)?.inbound ?? []);
        cache.set(zoneId, index);
      }
      return index.get(ruleId);
    },
  };
}

type EgressFacts = ReturnType<typeof prepareEgress>;

export function entirelyInside(
  destination: readonly AddressRange[],
  facts: ReturnType<typeof zoneSpace>,
  inboundFor: (zoneId: string) => readonly AddressRange[] | "*" | undefined,
): boolean {
  for (const part of destination) {
    if (!coveredBy(part, facts.managed) || firstOverlap(part, facts.outside))
      return false;
    // A binding or own-side pruning can exclude just one of two Zones with the
    // same addresses. Each overlapping Zone must enforce its own intersection.
    if (
      !facts.intersections(part, (zoneId, own) => {
        const inbound = inboundFor(zoneId);
        if (inbound === "*") return true;
        const intersection = {
          family: part.family,
          first: own.first > part.first ? own.first : part.first,
          last: own.last < part.last ? own.last : part.last,
        };
        return !!inbound && coveredBy(intersection, inbound);
      })
    )
      return false;
  }
  return true;
}

/** The ranges of a packed side. A tag, wildcard or ASG reference has none. */
export function sideRanges(values: readonly string[], read = addressRange) {
  return values.every(isAddress) ? addressUnion(values, read) : undefined;
}

function servicesOverlap(a: PlacedRow, b: PlacedRow): boolean {
  if (a.protocol !== "*" && b.protocol !== "*" && a.protocol !== b.protocol)
    return false;
  if (a.destinationPorts === "*" || b.destinationPorts === "*") return true;
  const left =
    "from" in a.destinationPorts ? [a.destinationPorts] : a.destinationPorts;
  const right =
    "from" in b.destinationPorts ? [b.destinationPorts] : b.destinationPorts;
  return left.some((l) => right.some((r) => l.from <= r.to && r.from <= l.to));
}

type Side = AddressRange[] | undefined;
function sidesOverlap(left: Side, right: Side) {
  // A tag or wildcard may match any address. It cannot prove containment.
  return !left || !right || left.some((a) => right.some((b) => overlaps(a, b)));
}

/** Step 5 runs after packing and before priority allocation. Retain the original packed rows. */
export function effectiveOutbound<T extends PlacedRow>(
  rows: readonly T[],
  zone: Zone,
  gateway: boolean,
  facts: EgressFacts,
): T[] {
  if (gateway) return rows.filter((row) => row.access === "allow");
  if (zone.settings.egressPosture === "strict") return [...rows];
  const kept: T[] = [];
  const denies: { row: T; source: Side; destination: Side }[] = [];
  const sides = new Map<readonly string[], Side>();
  function side(values: readonly string[]): Side {
    if (!sides.has(values)) sides.set(values, sideRanges(values));
    return sides.get(values);
  }
  for (const row of rows.toReversed()) {
    const destination = side(row.destination);
    if (row.access === "deny") {
      if (
        destination &&
        entirelyInside(destination, facts.space, (id) =>
          facts.inbound(id, row.origin.ruleId),
        )
      )
        continue;
      denies.push({ row, source: side(row.source), destination });
    } else if (
      destination &&
      destination.every((p) => coveredBy(p, facts.internal)) &&
      !denies.some(
        (deny) =>
          servicesOverlap(row, deny.row) &&
          sidesOverlap(destination, deny.destination) &&
          sidesOverlap(side(row.source), deny.source),
      )
    ) {
      continue;
    }
    kept.push(row);
  }
  return kept.reverse();
}
