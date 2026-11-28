import { evaluateFlow, type Flow, type FlowEndpoint } from "./evaluate.js";
import { sourcePackets } from "./tool-path-sources.js";
import { addressRange } from "./prefixes.js";
import type { TranslationSnapshot } from "./incremental.js";

/** Verify both managed sides of each initiating packet against the same pinned
 * inventory. An omitted NSG is safe only for an unmanaged endpoint. */
export function expiryPathHold(
  before: TranslationSnapshot,
  after: TranslationSnapshot,
  paths?: readonly Flow[],
) {
  if (!paths?.length) return "missingToolPaths";
  const facts = { scopes: before.base.zones, vnets: before.inventory.vnets };
  const subnets = new Map(
    before.inventory.subnets?.map((s) => [s.id.toLowerCase(), s.prefixes]),
  );
  const zones = before.base.zones.map((z) => ({
    id: z.managedNsgId.toLowerCase(),
    ranges: [
      ...(subnets.get(z.subnetId.toLowerCase()) ?? z.prefixes),
      ...z.settings.extraPrefixes,
    ].map(addressRange),
  }));
  function matchesZone(endpoint: FlowEndpoint) {
    const address = addressRange(endpoint.address);
    const possible = zones.filter((z) =>
      z.ranges.some(
        (range) =>
          range.family === address.family &&
          range.first <= address.first &&
          range.last >= address.last,
      ),
    );
    const nsg = endpoint.managedNsgId?.toLowerCase();
    return nsg ? possible.some((z) => z.id === nsg) : possible.length === 0;
  }
  function packetHold(path: Flow) {
    if (!matchesZone(path.source) || !matchesZone(path.destination))
      return "unknownToolPath";
    if (!path.source.managedNsgId && !path.destination.managedNsgId)
      return null;
    try {
      const current = evaluateFlow(before.nsgs, path, facts).verdict;
      const next = evaluateFlow(after.nsgs, path, facts).verdict;
      if (current === "allow" && next === "deny") return "closingToolPath";
      if (next !== "allow" && !(current === "deny" && next === "deny"))
        return "unknownToolPath";
    } catch (error) {
      if (error instanceof RangeError) return "unknownToolPath";
      throw error;
    }
    return null;
  }
  for (const path of paths) {
    const packets = sourcePackets(path, before, after);
    if (!packets.length) return "unknownToolPath";
    for (const packet of packets) {
      const hold = packetHold(packet);
      if (hold) return hold;
    }
  }
  return null;
}
