import type { Rule } from "@nsgfw/model";

/** Pinned facts for this IPv4 Zone-to-Zone translation. */
export interface PlacementInventory {
  readonly applicationGatewayV2SubnetIds: readonly string[];
  /** IPv4 CIDRs of unmanaged subnets and /32s of private endpoints without NSG filtering. */
  readonly outsideZonePrefixes: readonly string[];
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
  "platformException" | "intraZoneDefault" | "egressAllow" | "denyAll";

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
