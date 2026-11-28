export interface InventoryReason {
  code:
    | "reservedSubnet"
    | "serviceDelegation"
    | "forwardingNic"
    | "aksManagedNsg"
    | "toolSubnet";
  evidence: string;
}
export interface ObservedSubnet {
  id: string;
  name: string;
  vnetId: string;
  region: string;
  prefixes: string[];
  nsgId: string | null;
  privateEndpointNetworkPolicies:
    | "Enabled"
    | "Disabled"
    | "NetworkSecurityGroupEnabled"
    | "RouteTableEnabled";
  privateEndpointIps: string[];
  reasons: InventoryReason[];
}
export interface NetworkObservation {
  vnets: {
    id: string;
    name: string;
    region: string;
    addressSpaces: string[];
    peerings: {
      remoteVnetId: string;
      connected: boolean;
      allowVirtualNetworkAccess: boolean;
      coversWholeVnet: boolean;
    }[];
  }[];
  subnets: ObservedSubnet[];
  networkInterfaces: {
    id: string;
    name: string;
    ipForwarding: boolean;
    privateEndpointId: string | null;
    ipConfigurations: { subnetId: string; address: string }[];
  }[];
  privateEndpoints: {
    id: string;
    subnetId: string;
    networkInterfaceIds: string[];
  }[];
  privateEndpointSubnetIds: string[];
}
export interface InventoryState {
  environmentId: string;
  environmentName: string;
  status: "pending" | "complete" | "incomplete";
  observedAt: string | null;
  attemptedAt: string | null;
}
export interface ZoneOverview extends InventoryState {
  subnets: (ObservedSubnet & {
    classification: "zone" | "notZone" | "notOnboardable";
    zoneName: string | null;
  })[];
}

// Each admitted request consumes budget, including transport failures and retries.
export interface AzureReadBudget {
  run<T>(
    scope: string,
    send: () => Promise<{ value: T; cooldownMs: number }>,
  ): Promise<T>;
}
