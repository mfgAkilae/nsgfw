import type { WriterObservation } from "./handover.js";
import type { ZoneSettings } from "./schemas.js";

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
  asgUnsupported?: boolean;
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
/** An ARG snapshot of the legacy NSG, including both directions of association. */
export interface ObservedNsg {
  recoveryMarkers?: Record<string, string>;
  id: string;
  name: string;
  subnetIds: string[];
  nicIds: string[];
  /** Membership of ASGs referenced by these rules at capture time. */
  asgMembers?: Record<string, string[]>;
  ipv6OnlyAsgIds?: string[];
  rules: { id: string; name: string; properties: Record<string, unknown> }[];
}
export interface ObservedExternalAsg {
  id: string;
  owner?: string;
  members: {
    id: string;
    privateEndpoint?: true;
    addresses: { subnetId: string; address: string; vnetId?: string }[];
  }[];
  ipv6OnlyMemberIds: string[];
}
/** What ARM GETs proved about ASG members and ASGs that a Resource Graph read
 * lacks or shows elsewhere. */
export interface ArmMemberEvidence {
  /** Resources ARM answered with ResourceNotFound or ResourceGroupNotFound. */
  deleted: string[];
  /** By network interface ARM returned, the ASGs on its IPv4 IP configurations. */
  ipv4Asgs: Record<string, string[]>;
}
export interface NetworkObservation {
  workloadCatalogComplete?: true;
  /** Absent when the reader did not enumerate ASG resources. */
  externalAsgs?: ObservedExternalAsg[];
  /** By ASG, the members whose IPv6 IP configuration is in it too. */
  dualStackAsgMembers?: Record<string, string[]>;
  nsgs?: ObservedNsg[];
  managedNsgs?: { owner: string; snapshot: ObservedNsg }[];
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
    vmId?: string;
    scaleSet?: true;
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
  recoveryRevision?: string;
  recoveryResourceId?: string;
  recoverySince?: string;
  proposalKey: string;
  environmentId: string;
  subnetId: string;
  name: string;
  egressPosture: "destination-enforced" | "strict";
  includeDns: boolean;
  nsgName?: string;
  importMode?: "import" | "empty";
  preserveBehaviour?: boolean;
}
export interface ZoneRemovalProposal {
  flag?: {
    reason: "subscriptionLeft" | "subnetDeleted";
    admin: boolean;
    unavailable?: true;
    destination?: string;
  };
  token: string;
  gateway: boolean;
  rules: { id: string; name: string; deleted: boolean }[];
  groups: { id: string; name: string }[];
}
export interface ZoneProposal {
  writerSources?: WriterObservation[];
  existing?: {
    snapshot: ObservedNsg;
    disposition: "adopt" | "swap";
    notes: { code: string; severity: string; origin?: { name: string } }[];
    importedRules: string[];
    defaults: ZoneSettings["inheritedDefaults"] | null;
    problem?:
      | "invalidNsgName"
      | "zoneValidation"
      | "missingResourceGroup"
      | "zoneNameTaken";
  };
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
type SubnetSummary = Pick<
  ObservedSubnet,
  "id" | "name" | "vnetId" | "prefixes" | "reasons"
>;
type ManagedZoneEntry = SubnetSummary &
  Partial<ObservedSubnet> & {
    classification: "zone";
    inventoryFlag?: "subscriptionLeft" | "subnetDeleted";
    canRemove?: boolean;
    zoneId: string;
    zoneName: string;
  };
type RetiredEntry = SubnetSummary & {
  classification: "retired";
  canOnboard: boolean;
  managedNsgId: string;
  zoneId: null;
  zoneName: null;
};
type CandidateEntry = ObservedSubnet & {
  classification: "notZone" | "notOnboardable";
  zoneId: null;
  zoneName: null;
};
export interface ZoneOverview extends InventoryState {
  subnets: (ManagedZoneEntry | RetiredEntry | CandidateEntry)[];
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
