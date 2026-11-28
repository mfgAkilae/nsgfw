export interface AuditEvent {
  tenantId: string;
  actorId: string;
  actor: string;
  kind: string;
  action: string;
  subject: string;
  reason: string;
  ticket?: string | null;
  setId?: string | null;
  result: string;
  scopes: string[];
}
export interface AuditEntry extends AuditEvent {
  id: string;
  timestamp: string;
  ticket: string | null;
  setId: string | null;
  previousHash: string | null;
  hash: string;
}

export interface AuditChainHealth {
  status: "unverified" | "intact" | "broken";
  pending: boolean;
  checkedAt: string | null;
  through: string;
  checked: string;
  brokenId: string | null;
  recoveryId: string | null;
}
