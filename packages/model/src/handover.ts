export type WriterSource =
  "markers" | "resourceChanges" | "activityLog" | "repository";

export interface WriterFinding {
  resourceId: string;
  value: string;
  operation?: string;
  at?: string;
  recordId?: string;
  client?: string;
}

export interface WriterObservation {
  source: WriterSource;
  status: "complete" | "unknown";
  findings: WriterFinding[];
}

export interface WriterTarget {
  environmentId: string;
  subnetId: string;
  nsgId?: string;
  instanceId: string;
  /** An existing, verified onboarding path owns the resource in this Instance. */
  ownNsg: boolean;
}

export type ReadWriterEvidence = (
  target: WriterTarget,
) => Promise<WriterObservation[]>;

/** A future Terraform Environment supplies a reader scoped to its configured repo. */
export type ReadRepositoryWriters = (
  target: WriterTarget,
) => Promise<WriterObservation>;

export interface HandoverEvidence {
  zoneId: string;
  subnetId: string;
  nsgId?: string;
  disposition: "adopt" | "swap";
  sources: WriterObservation[];
  checks: (
    | "terraformResource"
    | "terraformSubnet"
    | "armSubnet"
    | "otherInstance"
    | "otherWriter"
    | "unknown"
  )[];
}
export interface HandoverConfirmation {
  id: string;
  key: string;
  revision: number;
  actorId: string;
  actor: string;
  at: string;
  evidence: HandoverEvidence[];
}
export interface HandoverReview {
  evidence: HandoverEvidence[];
  key?: string;
  confirmation?: HandoverConfirmation;
  canConfirm: boolean;
  required: boolean;
  stale: boolean;
}
