import { sameIpFamily } from "@nsgfw/model";
import ipaddr from "ipaddr.js";
import { azureLoadBalancerAddress, type Flow } from "./evaluate.js";
import type { TranslationSnapshot } from "./incremental.js";
import { addressRange, ipText, overlaps } from "./prefixes.js";

// For a fixed destination, these are the source-address predicates consulted by
// Zone resolution and evaluateFlow. Symbolic tags stay symbolic within each
// interval. Equality with the destination can correlate the two tag lookups.
function* sourcePredicates(snapshot: TranslationSnapshot) {
  const { inventory } = snapshot;
  for (const zone of snapshot.base.zones) {
    yield* zone.prefixes;
    yield* zone.settings.extraPrefixes;
  }
  for (const subnet of inventory.subnets ?? []) {
    yield* subnet.prefixes;
    yield* subnet.privateEndpointIps ?? [];
  }
  yield* inventory.outsideZonePrefixes;
  for (const vnet of inventory.vnets ?? []) yield* vnet.addressSpaces;
  for (const nsg of snapshot.nsgs) {
    yield* nsg.retiredSubnet?.prefixes ?? [];
    for (const rows of [nsg.inbound, nsg.outbound]) {
      for (const row of rows) {
        if ("sourcePartition" in row && row.sourcePartition[0] === "asg")
          continue;
        for (const source of row.source)
          if (source.includes("/") || ipaddr.isValid(source)) yield source;
      }
    }
  }
}

/** One packet per interval with identical predicates in both Versions. Never
 * enumerate the hosts in a prefix. An excessively fragmented policy is held. */
export function sourcePackets(
  path: Flow,
  before: TranslationSnapshot | null,
  after: TranslationSnapshot,
): Flow[] {
  // Older settings may predate path validation. No packet can witness a flow
  // between different families, even if both endpoints are unmanaged.
  if (!sameIpFamily(path.source.address, path.destination.address)) return [];
  if (!path.source.address.includes("/")) return [path];
  const range = addressRange(path.source.address);
  const starts = new Set([range.first]);
  const singleHost = range.first === range.last;
  if (!singleHost) {
    function split(prefix: string) {
      const other = addressRange(prefix);
      if (!overlaps(range, other)) return;
      if (other.first > range.first) starts.add(other.first);
      if (other.last < range.last) starts.add(other.last + 1n);
    }
    split(path.destination.address);
    split(azureLoadBalancerAddress);
    for (const snapshot of [before, after]) {
      if (!snapshot) continue;
      for (const prefix of sourcePredicates(snapshot)) {
        split(prefix);
        if (starts.size > 256) return [];
      }
    }
  }
  // ASG membership describes one IP configuration, not an entire subnet.
  const { asgIds, ...endpoint } = path.source;
  return [...starts]
    .sort((a, b) => Number(a - b))
    .map((start) => ({
      ...path,
      source: {
        ...endpoint,
        address: ipText(range.family, start),
        ...(singleHost && asgIds && { asgIds }),
      },
    }));
}
