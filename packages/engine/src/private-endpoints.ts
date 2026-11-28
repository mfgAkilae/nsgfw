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

export function privateEndpointFiltering(
  subnet: InventorySubnet | undefined,
): boolean | undefined {
  const policy = subnet?.privateEndpointNetworkPolicies;
  if (policy === "Disabled" || policy === "RouteTableEnabled") return false;
  const region = subnet?.region?.toLowerCase().replace(/\s+/g, "");
  if (!region) return undefined;
  if (
    unsupportedPrivateEndpointRegions.locations.includes(region) ||
    unsupportedPrivateEndpointRegions.locationPrefixes.some((prefix) =>
      region.startsWith(prefix),
    )
  )
    return false;
  if (policy === "Enabled" || policy === "NetworkSecurityGroupEnabled")
    return true;
  return undefined;
}

export function filtersPrivateEndpoints(subnet: InventorySubnet): boolean {
  return privateEndpointFiltering(subnet) === true;
}
