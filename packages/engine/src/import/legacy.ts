import type { Zone, ZoneSettings } from "@nsgfw/model";
import { addressUnion } from "../prefixes.js";
import type { Direction, PlacementInventory } from "../types.js";
import type { LegacyRule, LegacyWinner, ZoneImport } from "./types.js";
import { predicate, winningWitness } from "./witness.js";

function azureRow(
  direction: Direction,
  name: string,
  priority: number,
  access: LegacyRule["access"],
  source: string,
  destination: string,
) {
  const row: LegacyRule = {
    id: name,
    name,
    priority,
    access,
    source: [source],
    destination: [destination],
    direction,
    sourcePorts: "*",
    destinationPorts: "*",
    protocol: "*",
  };
  return {
    row,
    origin: { kind: "azureDefault", id: name, name, priority, access } as const,
    match: predicate(row),
  };
}

export function legacyPolicy(
  snapshot: ZoneImport,
  zone: Zone,
  own: readonly string[],
  inventory: PlacementInventory,
  zones: readonly Zone[],
) {
  const home = inventory.vnets?.find(
    (v) => v.id.toLowerCase() === zone.vnetId.toLowerCase(),
  );
  const peers = new Set(
    home?.peerings
      .filter(
        (p) => p.connected && p.allowVirtualNetworkAccess && p.coversWholeVnet,
      )
      .map((p) => p.remoteVnetId.toLowerCase()),
  );
  peers.add(zone.vnetId.toLowerCase());
  const subnets = inventory.subnets ?? zones;
  const local = addressUnion([
    ...subnets
      .filter((s) => peers.has(s.vnetId.toLowerCase()))
      .flatMap((s) => s.prefixes),
    ...(inventory.vnets ?? [])
      .filter((v) => peers.has(v.id.toLowerCase()))
      .flatMap((v) => v.addressSpaces),
  ]);
  const scope = addressUnion(own);
  type Row = {
    row: LegacyRule;
    origin: LegacyWinner;
    match: ReturnType<typeof predicate>;
  };
  const rules = (direction: Direction): Row[] => {
    const custom = (snapshot.effectiveRules ?? snapshot.nsg?.rules ?? [])
      .filter((r) => r.direction === direction)
      .toSorted((a, b) => a.priority - b.priority)
      .map((row) => ({
        row,
        match: predicate(row),
        origin: {
          kind: "custom",
          id: row.id,
          name: row.name,
          priority: row.priority,
          access: row.access,
        } as const,
      }));
    if (direction === "inbound")
      return [
        ...custom,
        azureRow(
          direction,
          "AllowVnetInBound",
          65000,
          "allow",
          "VirtualNetwork",
          "VirtualNetwork",
        ),
        azureRow(
          direction,
          "AllowAzureLoadBalancerInBound",
          65001,
          "allow",
          "AzureLoadBalancer",
          "*",
        ),
        azureRow(direction, "DenyAllInBound", 65500, "deny", "*", "*"),
      ];
    return [
      ...custom,
      azureRow(
        direction,
        "AllowVnetOutBound",
        65000,
        "allow",
        "VirtualNetwork",
        "VirtualNetwork",
      ),
      azureRow(
        direction,
        "AllowInternetOutBound",
        65001,
        "allow",
        "*",
        "Internet",
      ),
      azureRow(direction, "DenyAllOutBound", 65500, "deny", "*", "*"),
    ];
  };
  const inbound = rules("inbound"),
    outbound = rules("outbound");
  function reachable(rows: Row[], name: string) {
    const prior = [];
    for (const r of rows) {
      if (r.origin.kind === "azureDefault" && r.origin.name === name)
        return Boolean(
          winningWitness(
            [r.match],
            prior,
            scope,
            local,
            r.row.direction === "inbound",
          ),
        );
      prior.push(r.match);
    }
    return false;
  }
  const preserve = snapshot.preserveDefaults ?? true;
  const defaults: ZoneSettings["inheritedDefaults"] = {
    inboundFromVirtualNetwork:
      preserve && (!snapshot.nsg || reachable(inbound, "AllowVnetInBound")),
    outboundToVirtualNetwork:
      preserve && (!snapshot.nsg || reachable(outbound, "AllowVnetOutBound")),
    outboundToInternet:
      preserve &&
      (!snapshot.nsg || reachable(outbound, "AllowInternetOutBound")),
  };
  function before(rows: Row[], direction: Direction): Row[] {
    if (snapshot.nsg) return rows;
    const allow = azureRow(direction, "No NSG", 0, "allow", "*", "*");
    return [{ ...allow, origin: { kind: "noNsg", access: "allow" } }];
  }
  return {
    defaults,
    own,
    scope,
    local,
    inbound: before(inbound, "inbound"),
    outbound: before(outbound, "outbound"),
  };
}
