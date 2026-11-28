export type FlowDirection = "inbound" | "outbound";
export type FlowDays = 1 | 7 | 30;

export interface FlowTarget {
  subnetId: string;
  managedNsgId: string;
}
export interface TrafficFlow {
  source: string;
  destination: string;
  sourceHere: boolean;
  destinationHere: boolean;
  protocol: string;
  port: number | null;
  allowed: boolean;
  count: number;
  lastSeen: string;
  aclGroup: string;
  aclRule: string;
  layer: "nic" | "avnm" | null;
  interfaces: string[];
}
export type FlowData =
  | { status: "noAccess" | "unavailable" | "unconfigured" }
  | { status: "busy"; retryAfterSeconds?: number }
  | {
      status: "ready";
      rows: TrafficFlow[];
      newest: string | null;
      intervals: number[];
      filtered: boolean;
      truncated: boolean;
    };
export interface FlowReader {
  read(
    target: FlowTarget,
    direction: FlowDirection,
    days: FlowDays,
  ): Promise<FlowData>;
}
export type Decider =
  | {
      kind: "rule";
      id: string;
      name: string;
      number: number;
      emittedName: string;
    }
  | { kind: "default"; element: string }
  | { kind: "layer" | "unknown" };
export type ZoneFlows =
  | Exclude<FlowData, { status: "ready" }>
  | (Omit<Extract<FlowData, { status: "ready" }>, "rows"> & {
      rows: (TrafficFlow & { decider: Decider })[];
    });

export interface RuleHitRow {
  workspace: string;
  intervalStart: string;
  intervalEnd: string;
  aclGroup: string;
  aclRule: string;
  count: number;
  oldest: string;
  newest: string;
}

export interface RuleHit {
  count: number;
  oldest: string;
  newest: string;
  checkedAt: string;
}

export type RuleHitReader = (
  targets: readonly FlowTarget[],
  days: number,
  end: Date,
) => Promise<{ rows: RuleHitRow[]; completeGroups: string[] }>;
