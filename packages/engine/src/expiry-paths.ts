import { evaluateFlow, type Flow, type FlowEndpoint } from "./evaluate.js";
import { filtersPrivateEndpoints } from "./private-endpoints.js";
import { addressRange } from "./prefixes.js";
import type { TranslationSnapshot } from "./incremental.js";

/** Resolve each endpoint against this Version's own Zone geometry and pinned facts. */
function pathVerdict(
  snapshot: TranslationSnapshot,
  other: TranslationSnapshot,
) {
  const facts = {
    scopes: snapshot.base.zones,
    vnets: snapshot.inventory.vnets,
  };
  const subnets = new Map(
    snapshot.inventory.subnets?.map((s) => [s.id.toLowerCase(), s]),
  );
  const endpointSubnets = new Set(
    snapshot.inventory.privateEndpointSubnetIds?.map((id) => id.toLowerCase()),
  );
  const zones = snapshot.base.zones.map((z) => {
    const subnetId = z.subnetId.toLowerCase(),
      subnet = subnets.get(subnetId);
    return {
      id: z.managedNsgId.toLowerCase(),
      subnet,
      hasEndpoint: endpointSubnets.has(subnetId),
      ranges: [
        ...(subnet?.prefixes ?? z.prefixes),
        ...z.settings.extraPrefixes,
      ].map(addressRange),
    };
  });
  const otherNsgs = new Set(
    other.base.zones.map((z) => z.managedNsgId.toLowerCase()),
  );
  function resolve(endpoint: FlowEndpoint): FlowEndpoint | null {
    const address = addressRange(endpoint.address);
    const possible = zones.filter((z) =>
      z.ranges.some(
        (r) =>
          r.family === address.family &&
          r.first <= address.first &&
          r.last >= address.last,
      ),
    );
    const nsg = endpoint.managedNsgId?.toLowerCase();
    const unmanaged = {
      address: endpoint.address,
      ...(endpoint.asgIds && { asgIds: endpoint.asgIds }),
    };
    if (!possible.length) {
      // The other Version can introduce the first managed association for this address.
      return !nsg || (otherNsgs.has(nsg) && !zones.some((z) => z.id === nsg))
        ? unmanaged
        : null;
    }
    const [first, second] = possible;
    const selected = nsg
      ? possible.find((z) => z.id === nsg)
      : first && !second && !otherNsgs.has(first.id)
        ? first
        : undefined;
    if (!selected) return null;
    const { subnet } = selected;
    if (!subnet || !filtersPrivateEndpoints(subnet)) {
      // A deny on an unfiltered private endpoint must never mask a closure on the other side.
      if (selected.hasEndpoint && !subnet?.privateEndpointIps?.length)
        return null;
      if (
        subnet?.privateEndpointIps?.some((ip) => {
          const pe = addressRange(ip);
          return pe.family === address.family && pe.first === address.first;
        })
      ) {
        if (
          !subnet.privateEndpointNetworkPolicies ||
          (!subnet.region &&
            ["Enabled", "NetworkSecurityGroupEnabled"].includes(
              subnet.privateEndpointNetworkPolicies,
            ))
        )
          return null;
        return unmanaged;
      }
    }
    return { ...endpoint, managedNsgId: selected.id };
  }
  return (path: Flow) => {
    const source = resolve(path.source),
      destination = resolve(path.destination);
    if (!source || !destination) return "unknown";
    // With both endpoints unmanaged, this Instance adds no NSG restriction.
    if (!source.managedNsgId && !destination.managedNsgId) return "allow";
    try {
      return evaluateFlow(
        snapshot.nsgs,
        { ...path, source, destination },
        facts,
      ).verdict;
    } catch (error) {
      if (error instanceof RangeError) return "unknown";
      throw error;
    }
  };
}

export function evaluateToolPaths(
  before: TranslationSnapshot | null,
  after: TranslationSnapshot,
  paths: readonly Flow[],
) {
  const previous = before && pathVerdict(before, after);
  const candidate = pathVerdict(after, before ?? after);
  const results = paths.map((path) => {
    const from = previous?.(path) ?? "unknown";
    const to = candidate(path);
    const status =
      (from !== "allow" && from !== "deny") || (to !== "allow" && to !== "deny")
        ? ("unverifiable" as const)
        : from === "allow" && to === "deny"
          ? ("closing" as const)
          : ("safe" as const);
    return { path, before: from, after: to, status };
  });
  const hold = !results.length
    ? ("missingToolPaths" as const)
    : results.some((r) => r.status === "unverifiable")
      ? ("unknownToolPath" as const)
      : results.some((r) => r.status === "closing")
        ? ("closingToolPath" as const)
        : null;
  return { results, hold };
}

/** The expiry worker's original hold-code contract. */
export function expiryPathHold(
  before: TranslationSnapshot,
  after: TranslationSnapshot,
  paths: readonly Flow[] = [],
) {
  return evaluateToolPaths(before, after, paths).hold;
}
