export type DeploymentStatus =
  "queued" | "running" | "failed" | "deployed" | "superseded";
export type WriteStatus =
  "pending" | "inflight" | "uncertain" | "confirmed" | "failed" | "superseded";

export interface DeploymentBadge {
  environmentId: string;
  environmentName: string;
  status: DeploymentStatus;
}
export interface DeploymentSummary extends DeploymentBadge {
  version: number;
  error: string | null;
  description: string;
  actor: string;
  committedAt: string;
  totalWrites: number;
  confirmedWrites: number;
}
export interface DeploymentEnvironment {
  environmentId: string;
  environmentName: string;
  deploymentMode: string;
  latest: DeploymentSummary | null;
}
export interface DeploymentDependency {
  // The referenced write might be outside the viewer's Scope or not planned yet.
  id: string | null;
  version?: number;
  environmentId: string | null;
  resourceId: string | null;
  status: WriteStatus | null;
  seconds: number;
}
export interface DeploymentWait {
  resourceId: string | null;
  version: number | null;
  kind: "succeeded" | "settle" | "privateEndpointSettle";
  seconds: number;
  readyAt: string | null;
  error: string | null;
  crossings: {
    sourceZone: string;
    destinationZone: string;
    source: string;
    destination: string;
    protocol: string;
    destinationPort: number;
  }[];
}
export interface DeploymentWrite {
  id: string;
  position: number;
  resourceId: string;
  kind: "createNsg" | "updateNsg" | "deleteNsg" | "associateSubnet";
  status: WriteStatus;
  error: string | null;
  attempts: number;
  confirmedAt: string | null;
  lastError: string | null;
  canRetry: boolean;
  dependencies: DeploymentDependency[];
  // API replicas before migration 020 do not include active waits.
  waits?: DeploymentWait[];
}
export interface DeploymentDetail extends DeploymentSummary {
  canRetry: boolean;
  retryQueued: boolean;
  writes: DeploymentWrite[];
}
