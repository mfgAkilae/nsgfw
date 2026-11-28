export interface LayerRule {
  id: string;
  name: string;
  direction: "inbound" | "outbound";
  priority: number;
  action: "Allow" | "Deny" | "AlwaysAllow";
  protocol: string;
  sources: LayerAddress[];
  destinations: LayerAddress[];
  sourcePorts: string[];
  destinationPorts: string[];
  defaultRule: boolean;
}

export interface LayerAddress {
  kind: "prefix" | "serviceTag" | "networkGroup" | "asg" | "azure";
  value: string;
}

export interface AdminLayerRule extends LayerRule {
  managerId: string;
  groupIds: string[];
  flag?: string;
}

export interface NicLayerFacts {
  interfaceCount: number;
  groups: { id: string; interfaceIds: string[]; rules: LayerRule[] }[];
}

export type LayerRead<T> =
  | { status: "complete"; attemptedAt: string; observedAt: string; facts: T }
  | { status: "unavailable"; attemptedAt: string; observedAt: string | null }
  | { status: "pending"; attemptedAt: null; observedAt: null };

export type AvnmApplicability = "applies" | "exempt" | "unknown";

export interface ZoneSecurityLayers {
  avnm: LayerRead<AdminLayerRule[]>;
  avnmApplicability: { status: AvnmApplicability; observedAt: string | null };
  nic: LayerRead<NicLayerFacts>;
}
