import { anyService, ruleBaseSchema, type Rule, type Zone } from "@nsgfw/model";
import type { PlacementInventory } from "../src/index.js";

export function present<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Missing fixture value");
  return value;
}

export function zone(id: string, prefix: string, vnetId = "spoke"): Zone {
  return {
    id,
    name: id,
    environmentId: "example",
    vnetId,
    subnetId: "subnet-" + id,
    managedNsgId: "nsg-" + id,
    prefixes: [prefix],
    settings: {
      egressPosture: "destination-enforced",
      extraPrefixes: [],
      inheritedDefaults: {
        inboundFromVirtualNetwork: false,
        outboundToVirtualNetwork: false,
        outboundToInternet: false,
      },
    },
  };
}

export function rule(
  id: string,
  source: string,
  destination: string,
  service: string = anyService.id,
): Rule {
  return {
    id,
    name: id,
    source: [source],
    destination: [destination],
    service: [service],
    action: "allow",
    enabled: true,
    comment: "",
    ticketReference: "",
    owner: { kind: "group", id: "editors" },
  };
}

export function example(rules: Rule[] = []) {
  const zones = [
    zone("web", "10.1.1.0/24"),
    zone("app", "10.1.2.0/24"),
    zone("db", "10.1.3.0/24"),
    zone("api", "10.1.4.0/24"),
  ];
  present(zones[3]).settings.egressPosture = "strict";
  return ruleBaseSchema.parse({
    zones,
    rules,
    addresses: [
      { id: "internet", name: "Internet", kind: "serviceTag", tag: "Internet" },
      {
        id: "host",
        name: "Host",
        kind: "ip",
        address: "10.1.2.5",
        vnetBinding: ["spoke"],
      },
      { id: "group", name: "Group", kind: "addressGroup", members: ["host"] },
      {
        id: "nested",
        name: "Nested",
        kind: "addressGroup",
        members: ["group"],
      },
      { id: "range", name: "Range", kind: "cidr", prefix: "10.1.0.0/16" },
      { id: "clients", name: "Clients", kind: "subnet", subnetId: "unmanaged" },
      { id: "network", name: "Network", kind: "vnet", vnetId: "spoke" },
    ],
    services: [
      {
        kind: "service",
        id: "app-port",
        name: "App",
        protocol: "tcp",
        ports: { from: 8080, to: 8080 },
      },
    ],
    serviceGroups: [
      {
        id: "ports",
        name: "Ports",
        kind: "serviceGroup",
        members: ["app-port"],
      },
    ],
  });
}

export const compact: PlacementInventory = {
  applicationGatewayV2SubnetIds: [],
  outsideZonePrefixes: [],
};

export function inventory(zones: Zone[]) {
  return {
    ...compact,
    privateEndpointSubnetIds: [],
    vnets: [{ id: "spoke", peerings: [], addressSpaces: ["10.1.0.0/16"] }],
    subnets: [
      ...zones.map((z) => ({
        id: z.subnetId,
        vnetId: z.vnetId,
        prefixes: z.prefixes,
        privateEndpointIps: [] as string[],
        region: "eastus",
        privateEndpointNetworkPolicies: "Enabled" as const,
      })),
      { id: "unmanaged", vnetId: "elsewhere", prefixes: ["172.16.0.0/24"] },
    ],
  } satisfies PlacementInventory;
}
