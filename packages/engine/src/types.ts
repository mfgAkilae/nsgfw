import type { Rule } from "@nsgfw/model";

export interface InventoryVnet {
  readonly id: string;
  readonly dnsServers?: readonly string[];
  readonly addressSpaces: readonly string[];
  readonly peerings: readonly {
    readonly remoteVnetId: string;
    readonly connected: boolean;
    readonly allowVirtualNetworkAccess: boolean;
    readonly coversWholeVnet: boolean;
  }[];
}

/** Subnet and private endpoint facts pinned in the Version's inventory. */
export interface InventorySubnet {
  readonly id: string;
  readonly vnetId: string;
  readonly prefixes: readonly string[];
  readonly region?: string;
  readonly asgUnsupported?: boolean;
  readonly privateEndpointIps?: readonly string[];
  readonly privateEndpointNetworkPolicies?:
    | "Enabled"
    | "NetworkSecurityGroupEnabled"
    | "Disabled"
    | "RouteTableEnabled";
}

/** Older Versions stored only legacy Import prefix evidence for an ASG. */
export type InventoryExternalAsg =
  | (import("@nsgfw/model/inventory").ObservedExternalAsg & { missing?: true })
  | { id: string; addresses: readonly string[] };

/** Supplied collections represent a complete inventory snapshot. */
export interface PlacementInventory {
  readonly networkInterfaces?: readonly import("@nsgfw/model/inventory").NetworkObservation["networkInterfaces"][number][];
  readonly privateEndpoints?: readonly import("@nsgfw/model/inventory").NetworkObservation["privateEndpoints"][number][];
  readonly subscriptions?: readonly { id: string; environmentId: string }[];
  readonly externalAsgs?: readonly InventoryExternalAsg[];
  readonly vnets?: readonly InventoryVnet[];
  readonly applicationGatewayV2SubnetIds: readonly string[];
  /** Prefixes of unmanaged subnets and host addresses of private endpoints without NSG filtering. */
  readonly outsideZonePrefixes: readonly string[];
  readonly subnets?: readonly InventorySubnet[];
  /** Presence regardless of NSG filtering. Endpoint IPs, when available, are in subnets. */
  readonly privateEndpointSubnetIds?: readonly string[];
  readonly projectedUsage?: readonly ProjectedUsage[];
}

export interface ProjectedUsage {
  managedNsgId: string;
  resourceId: string;
  limit:
    | "nsgsPerRegion"
    | "asgsPerRegion"
    | "asgsPerIpConfiguration"
    | "ipConfigurationsPerAsg";
  /** Projected total including resources outside tool management. */
  count: number;
}

export type Direction = "inbound" | "outbound";
export interface PortRange {
  from: number;
  to: number;
}
export interface ServiceMatch {
  protocol: "*" | "Tcp" | "Udp" | "Icmp" | "Esp" | "Ah";
  destinationPorts: "*" | PortRange | readonly PortRange[];
}

export interface RuleMatch extends ServiceMatch {
  access: Rule["action"];
  source: readonly string[];
  destination: readonly string[];
  // A Service restricts the destination port. The source port is always unrestricted.
  sourcePorts: "*";
}

export interface RulePlacement extends RuleMatch {
  origin: { kind: "rule"; ruleId: Rule["id"] };
}

export type PartitionKey =
  | readonly ["any"]
  | readonly ["prefix", 4 | 6]
  | readonly ["fallback", string, 4 | 6]
  | readonly ["tag", string]
  | readonly ["asg", number];

export interface PackedRule extends RulePlacement {
  name: string;
  description: string;
  sourcePartition: PartitionKey;
  destinationPartition: PartitionKey;
}

export interface PreviousRule {
  readonly name: string;
  readonly priority: number;
}
export interface PreviousNsg {
  readonly managedNsgId: string;
  readonly inbound: readonly PreviousRule[];
  readonly outbound: readonly PreviousRule[];
}

type PostureElement =
  | "platformException"
  | "intraZoneDefault"
  | "inboundFromVirtualNetwork"
  | "outboundToVirtualNetwork"
  | "outboundToInternet"
  | "egressAllow"
  | "denyAll";

export interface FrameRule extends RuleMatch {
  origin: { kind: "system"; element: PostureElement };
  name: string;
  priority: number;
}

export type NsgRule = FrameRule | (PackedRule & { priority: number });

export interface ManagedNsg {
  /** A removed Zone leaves its protected subnet associated with this NSG. */
  retiredSubnet?: Pick<InventorySubnet, "id" | "vnetId" | "prefixes">;
  zoneId: string;
  managedNsgId: string;
  inbound: NsgRule[];
  outbound: NsgRule[];
}
