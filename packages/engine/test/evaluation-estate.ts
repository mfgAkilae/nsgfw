import {
  anyService,
  ruleBaseSchema,
  zoneSchema,
  type Rule,
  type Zone,
} from "@nsgfw/model";
import type { PlacementInventory, Flow } from "@nsgfw/engine";

export const inventory: PlacementInventory = {
  applicationGatewayV2SubnetIds: [],
  outsideZonePrefixes: [],
  vnets: [
    { id: "spoke1", addressSpaces: ["10.1.0.0/16"], peerings: [] },
    { id: "spoke2", addressSpaces: ["10.2.0.0/16"], peerings: [] },
  ],
};
export function zone(id: string, prefix: string, vnetId = "spoke1"): Zone {
  return zoneSchema.parse({
    id,
    name: id,
    managedNsgId: "nsg-" + id,
    environmentId: "estate",
    vnetId,
    subnetId: "subnet-" + id,
    prefixes: [prefix],
    settings: {
      extraPrefixes: [],
      inheritedDefaults: {
        inboundFromVirtualNetwork: false,
        outboundToVirtualNetwork: false,
        outboundToInternet: false,
      },
    },
  });
}
export function rule(id: string, changes: Partial<Rule> = {}): Rule {
  return {
    id,
    name: id,
    enabled: true,
    action: "allow",
    source: ["web"],
    destination: ["db"],
    service: [anyService.id],
    comment: "",
    ticketReference: "",
    owner: { kind: "group", id: "network" },
    ...changes,
  };
}
export function estate(
  rules: Rule[],
  zones = [zone("web", "10.1.1.0/24"), zone("db", "10.1.3.0/24")],
) {
  return ruleBaseSchema.parse({
    zones,
    rules,
    serviceGroups: [],
    addresses: [
      { id: "internet", kind: "serviceTag", tag: "Internet", name: "Internet" },
      { id: "vnet", kind: "serviceTag", tag: "VirtualNetwork", name: "VNet" },
    ],
    services: [
      {
        id: "sql",
        kind: "service",
        name: "MSSQL",
        protocol: "tcp",
        ports: { from: 1433, to: 1433 },
      },
    ],
  });
}
export const packet: Flow = {
  source: { address: "10.1.1.4", managedNsgId: "nsg-web" },
  destination: { address: "10.1.3.4", managedNsgId: "nsg-db" },
  protocol: "tcp",
  port: 1433,
};
