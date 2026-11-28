import type { Rule } from "@nsgfw/model";

export interface InventoryVnet {
  readonly id: string;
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
  readonly privateEndpointIps?: readonly string[];
  readonly privateEndpointNetworkPolicies?:
    | "Enabled"
    | "NetworkSecurityGroupEnabled"
    | "Disabled"
    | "RouteTableEnabled";
}

/** Supplied collections represent a complete inventory snapshot. */
export interface PlacementInventory {
  readonly vnets?: readonly InventoryVnet[];
  readonly applicationGatewayV2SubnetIds: readonly string[];
  /** IPv4 CIDRs of unmanaged subnets and /32s of private endpoints without NSG filtering. */
  readonly outsideZonePrefixes: readonly string[];
  readonly subnets?: readonly InventorySubnet[];
  /** Presence regardless of NSG filtering. Endpoint IPs, when available, are in subnets. */
  readonly privateEndpointSubnetIds?: readonly string[];
}

export interface ServiceMatch {
  protocol: "*" | "Tcp" | "Udp" | "Icmp" | "Esp" | "Ah";
  destinationPorts: "*" | { from: number; to: number };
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

export type NsgRule = FrameRule | (RulePlacement & { priority: number });

export interface ManagedNsg {
  zoneId: string;
  managedNsgId: string;
  inbound: NsgRule[];
  outbound: NsgRule[];
}
