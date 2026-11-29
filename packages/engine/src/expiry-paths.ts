import {
  evaluateFlow,
  type Flow,
  type FlowDecision,
  type FlowEndpoint,
} from "./evaluate.js";
import { privateEndpointFiltering } from "./private-endpoints.js";
import { addressRange, addressUnion, firstOverlap } from "./prefixes.js";
import type { TranslationSnapshot } from "./incremental.js";
import { sourcePackets } from "./tool-path-sources.js";
import { targetInventory } from "./translation-result.js";

type Verdict = FlowDecision["verdict"] | "unknown";

function managedSubnets(snapshot: TranslationSnapshot) {
  const active = snapshot.base.zones.map((z) => ({
    managedNsgId: z.managedNsgId,
    vnetId: z.vnetId,
    subnetId: z.subnetId,
    prefixes: z.prefixes,
    extraPrefixes: z.settings.extraPrefixes,
  }));
  const retired = snapshot.nsgs.flatMap((n) =>
    n.retiredSubnet
      ? [
          {
            managedNsgId: n.managedNsgId,
            vnetId: n.retiredSubnet.vnetId,
            subnetId: n.retiredSubnet.id,
            prefixes: n.retiredSubnet.prefixes,
            extraPrefixes: [],
          },
        ]
      : [],
  );
  return [...active, ...retired];
}

/** Resolve each endpoint against this Version's own Zone geometry and pinned facts. */
function pathVerdict(
  snapshot: TranslationSnapshot,
  other: TranslationSnapshot,
) {
  const geometry = managedSubnets(snapshot);
  const facts = {
    scopes: geometry,
    vnets: snapshot.inventory.vnets,
  };
  const subnets = new Map(
    snapshot.inventory.subnets?.map((s) => [s.id.toLowerCase(), s]),
  );
  const inventoryFor = targetInventory(snapshot.inventory);
  const outside = addressUnion(snapshot.inventory.outsideZonePrefixes);
  const zones = geometry.map((z) => {
    const subnetId = z.subnetId.toLowerCase(),
      subnet = subnets.get(subnetId);
    return {
      id: z.managedNsgId.toLowerCase(),
      filtering: privateEndpointFiltering(subnet),
      endpointIps: subnet?.privateEndpointIps?.map(addressRange),
      mayHaveUnlocatedEndpoints:
        !subnet?.privateEndpointIps?.length &&
        inventoryFor(z).hasPrivateEndpoint !== false,
      ranges: [...(subnet?.prefixes ?? z.prefixes), ...z.extraPrefixes].map(
        addressRange,
      ),
    };
  });
  const otherNsgs = new Set(
    managedSubnets(other).map((z) => z.managedNsgId.toLowerCase()),
  );
  function resolve(endpoint: FlowEndpoint): FlowEndpoint[] {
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
        ? [unmanaged]
        : [];
    }
    const [first, second] = possible;
    const selected = nsg
      ? possible.find((z) => z.id === nsg)
      : first && !second
        ? first
        : undefined;
    if (!selected) return [];
    const { filtering, endpointIps, mayHaveUnlocatedEndpoints } = selected;
    const knownEndpoint = endpointIps?.some(
      (ip) => ip.family === address.family && ip.first === address.first,
    );
    if (knownEndpoint && filtering === false) return [unmanaged];
    // A stable Zone needs explicit attribution unless this address is known
    // to bypass its NSG. Onboarding introduces an unambiguous association.
    if (!nsg && otherNsgs.has(selected.id)) return [];
    const managed = { ...endpoint, managedNsgId: selected.id };
    // Legacy outside /32s can denote unfiltered private endpoints. Overlap
    // alone cannot identify the subnet in estates with reused addresses.
    if (
      firstOverlap(address, outside) ||
      (filtering !== true && (knownEndpoint || mayHaveUnlocatedEndpoints))
    ) {
      return [managed, unmanaged];
    }
    return [managed];
  }
  return (path: Flow): Verdict => {
    const sources = resolve(path.source),
      destinations = resolve(path.destination);
    let result: Verdict | undefined;
    try {
      for (const source of sources)
        for (const destination of destinations) {
          const verdict =
            !source.managedNsgId && !destination.managedNsgId
              ? "allow"
              : evaluateFlow(
                  snapshot.nsgs,
                  { ...path, source, destination },
                  facts,
                ).verdict;
          if (result !== undefined && result !== verdict) return "unknown";
          result = verdict;
        }
    } catch (error) {
      if (error instanceof RangeError) return "unknown";
      throw error;
    }
    return result ?? "unknown";
  };
}

// Mixed means definite allow and deny on different source intervals. Unknown
// or conditional evidence anywhere prevents confirmation of the whole prefix.
function summarize(verdicts: Set<Verdict>) {
  if (verdicts.size === 1) return [...verdicts][0] ?? "unknown";
  return verdicts.size === 2 && verdicts.has("allow") && verdicts.has("deny")
    ? "mixed"
    : "unknown";
}

export function evaluateToolPaths(
  before: TranslationSnapshot | null,
  after: TranslationSnapshot,
  paths: readonly Flow[],
) {
  let previous: ReturnType<typeof pathVerdict> | undefined;
  let candidate: ReturnType<typeof pathVerdict> | undefined;
  const results = paths.map((path) => {
    if (before) previous ??= pathVerdict(before, after);
    candidate ??= pathVerdict(after, before ?? after);
    const from = new Set<Verdict>(),
      to = new Set<Verdict>();
    let closingSource: string | undefined;
    for (const packet of sourcePackets(path, before, after)) {
      const prior = previous?.(packet) ?? "unknown";
      const next = candidate(packet);
      from.add(prior);
      to.add(next);
      if (prior === "allow" && next === "deny")
        closingSource ??= packet.source.address;
    }
    const prior = summarize(from),
      next = summarize(to);
    const verifiable = (v: ReturnType<typeof summarize>) =>
      v === "allow" || v === "deny" || v === "mixed";
    const status =
      !verifiable(prior) || !verifiable(next)
        ? ("unverifiable" as const)
        : closingSource
          ? ("closing" as const)
          : ("safe" as const);
    return {
      path,
      before: prior,
      after: next,
      status,
      ...(closingSource && (from.size > 1 || to.size > 1) && { closingSource }),
    };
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
