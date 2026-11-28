import type { NetworkObservation } from "../packages/model/dist/inventory.js";

export const group =
  "/subscriptions/aaa00000-0000-4000-8000-000000000002/resourceGroups/Networks";
export const vnetId =
  group.toLowerCase() + "/providers/microsoft.network/virtualnetworks/spoke";
export function onboardingFixture(): NetworkObservation {
  return {
    naming: {
      subscriptions: {
        [group.split("/").slice(0, 3).join("/")]: "Development",
      },
      resourceGroups: [group],
      nsgIds: [],
    },
    vnets: [
      {
        id: vnetId,
        name: "Spoke",
        region: "eastus",
        addressSpaces: ["10.26.0.0/16", "fd00:26::/48"],
        peerings: [],
        dnsServers: ["10.26.0.4", "10.26.0.5"],
      },
    ],
    subnets: ["blue", "green", "dual"].map((name, i) => ({
      id: vnetId + "/subnets/" + name,
      name,
      vnetId,
      region: "eastus",
      prefixes: [
        "10.26." + String(i + 2) + ".0/24",
        ...(name === "dual" ? ["fd00:26:0:4::/64"] : []),
      ],
      privateEndpointNetworkPolicies: "Enabled",
      privateEndpointIps: [],
      reasons: [],
      nsgId: null,
    })),
    networkInterfaces: [],
    privateEndpoints: [],
    privateEndpointSubnetIds: [],
  };
}
