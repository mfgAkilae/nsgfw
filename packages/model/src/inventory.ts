export function reservedZoneSubnet(name: string) {
  return ["gatewaysubnet", "routeserversubnet", "azurefirewallsubnet"].includes(
    name.toLowerCase(),
  );
}
export function excludesZoneDelegation(service: string) {
  return [
    "microsoft.sql/managedinstances",
    "microsoft.databricks/workspaces",
  ].includes(service.toLowerCase());
}

export interface InventoryReason {
  code:
    | "reservedSubnet"
    | "serviceDelegation"
    | "forwardingNic"
    | "aksManagedNsg"
    | "unknownGatewaySku"
    | "toolSubnet";
  evidence: string;
}
export interface ObservedSubnet {
  applicationGatewayV2?: boolean;
  applicationGatewayIPConfigurationIds?: string[];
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
  /** Absent in observations made before Zone onboarding was introduced. */
  naming?: {
    subscriptions: Record<string, string>;
    resourceGroups: string[];
    nsgIds: string[];
  };
  vnets: {
    id: string;
    name: string;
    region: string;
    dnsServers?: string[];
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

export interface ZoneOnboardingInput {
  proposalKey: string;
  environmentId: string;
  subnetId: string;
  name: string;
  egressPosture: "destination-enforced" | "strict";
  includeDns: boolean;
  nsgName?: string;
}
export interface ZoneProposal {
  gateway: boolean;
  unfilteredEndpoints: boolean;
  proposalKey: string;
  name: string;
  nsgName: string;
  needsNsgName: boolean;
  resourceGroup: string;
  dnsServers: readonly string[];
  token: string;
}
export interface InventoryState {
  environmentId: string;
  environmentName: string;
  status: "pending" | "complete" | "incomplete";
  observedAt: string | null;
  attemptedAt: string | null;
}
type ManagedZoneEntry = Pick<
  ObservedSubnet,
  "id" | "name" | "vnetId" | "prefixes" | "reasons"
> &
  Partial<ObservedSubnet> & {
    classification: "zone";
    zoneId: string;
    zoneName: string;
  };
type CandidateEntry = ObservedSubnet & {
  classification: "notZone" | "notOnboardable";
  zoneId: null;
  zoneName: null;
};
export interface ZoneOverview extends InventoryState {
  subnets: (ManagedZoneEntry | CandidateEntry)[];
}

export class AzureReadDeferred extends Error {
  constructor(
    message: string,
    readonly retryMs: number,
  ) {
    super(message);
  }
}

// Each admitted request consumes budget, including transport failures and retries.
export interface AzureReadBudget {
  run<T>(
    scope: string,
    send: () => Promise<{ value: T; cooldownMs: number }>,
  ): Promise<T>;
}
