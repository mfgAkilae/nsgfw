import type { RuleBase, Zone } from "@nsgfw/model";
import { required, resolveCoverage } from "./coverage.js";
import { effectiveOutbound, prepareEgress } from "./egress.js";
import { frame } from "./frame.js";
import { packRule } from "./packing.js";
import type { PackedRule, PlacementInventory } from "./types.js";

interface ZoneRules {
  zone: Zone;
  prefixes: string[];
  inbound: PackedRule[];
  outbound: PackedRule[];
}

export function placementTargets(
  base: RuleBase,
  inventory: PlacementInventory,
) {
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
      const rows = packRule(
        rule,
        candidate.direction,
        candidate.source,
        candidate.destination,
        candidate.services,
      );
      for (const row of rows) target[candidate.direction].push(row);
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
    const fixed = frame(
      rules.zone,
      rules.prefixes,
      gateway,
      base.internalAddressSpace,
    );
    return {
      fixed,
      subnetId: rules.zone.subnetId,
      inbound: rules.inbound,
      outbound,
    };
  });
}
