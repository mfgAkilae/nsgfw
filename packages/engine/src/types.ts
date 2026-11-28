import type { Rule } from "@nsgfw/model";

/** Pinned facts for this IPv4 Zone-to-Zone translation. */
export interface PlacementInventory {
  readonly applicationGatewayV2SubnetIds: readonly string[];
  /** IPv4 CIDRs of unmanaged subnets and /32s of private endpoints without NSG filtering. */
  readonly outsideZonePrefixes: readonly string[];
  /** All Version inventory subnets with private endpoints, including filtered endpoints. */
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
  "platformException" | "intraZoneDefault" | "egressAllow" | "denyAll";

export interface FrameRule extends RuleMatch {
  origin: { kind: "system"; element: PostureElement };
  name: string;
  priority: number;
}

export type NsgRule = FrameRule | (PackedRule & { priority: number });

export interface ManagedNsg {
  zoneId: string;
  managedNsgId: string;
  inbound: NsgRule[];
  outbound: NsgRule[];
}
