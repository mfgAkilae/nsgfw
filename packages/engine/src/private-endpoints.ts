import type { InventorySubnet } from "./types.js";

// Pinned documentation facts used for this engine version.
const unsupportedPrivateEndpointRegions = {
  source:
    "https://learn.microsoft.com/en-us/azure/private-link/private-endpoint-overview#network-security-group",
  checkedOn: "2026-11-28",
  locations: [
    "westindia",
    "australiacentral2",
    "southafricawest",
    "brazilsoutheast",
  ],
  // ARM location names for all Government (including DoD) and China regions.
  locationPrefixes: ["usgov", "usdod", "ussec", "usnat", "china"],
};

export function filtersPrivateEndpoints(subnet: InventorySubnet): boolean {
  const region = subnet.region?.toLowerCase().replace(/\s+/g, "");
  return Boolean(
    region &&
    (subnet.privateEndpointNetworkPolicies === "Enabled" ||
      subnet.privateEndpointNetworkPolicies ===
        "NetworkSecurityGroupEnabled") &&
    !unsupportedPrivateEndpointRegions.locations.includes(region) &&
    !unsupportedPrivateEndpointRegions.locationPrefixes.some((prefix) =>
      region.startsWith(prefix),
    ),
  );
}
