import type { Rule } from "@nsgfw/model";

/** Subnet and private endpoint facts pinned in the Version's inventory. */
export interface PlacementSubnet {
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
export interface PlacementInventory {
  readonly applicationGatewayV2SubnetIds: readonly string[];
  /** IPv4 CIDRs of unmanaged subnets and /32s of private endpoints without NSG filtering. */
  readonly outsideZonePrefixes: readonly string[];
  readonly subnets?: readonly PlacementSubnet[];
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
