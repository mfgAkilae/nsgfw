import { sql, type Kysely } from "kysely";
import type { AuditEvent } from "@nsgfw/model";
import type { Database } from "./index.js";

export interface DeploymentChange {
  environment_id: string;
  version: number;
  status: string;
  error?: string | null;
  resource?: { id: string; kind: string; scopes: string[] };
}

/** Record only durable transitions. Polling an unchanged resource has no audit entry. */
export async function auditDeployment(
  trx: Kysely<Database>,
  record: (event: AuditEvent) => void,
  tenant: string,
  changes: DeploymentChange[],
) {
  if (!changes.length) return;
  const versions = [...new Set(changes.map((c) => c.version))];
  const commits = await sql<{
    number: number;
    set_id: string;
    description: string;
    ticket: string | null;
  }>`select c.number,c.set_id,c.description,c.ticket
    from version_commit c join change_set s on s.id=c.set_id
    where c.number=any(${versions}::integer[]) and s.tenant_id=${tenant}`.execute(
    trx,
  );
  const headers = new Map(commits.rows.map((c) => [c.number, c]));
  for (const change of changes) {
    const commit = headers.get(change.version);
    if (!commit) throw new Error("Missing ARM Deployment Commit.");
    record({
      actorId: "nsgfw",
      actor: "nsgfw",
      tenantId: tenant,
      kind: change.status === "failed" ? "failed" : "automatic",
      action: change.resource ? "armResourceWrite" : "armDeployment",
      subject:
        "V" +
        String(change.version) +
        " · " +
        (change.resource
          ? change.resource.kind + " " + change.resource.id
          : change.environment_id),
      setId: commit.set_id,
      ticket: commit.ticket,
      reason: change.error ?? commit.description,
      result: change.status,
      scopes: change.resource?.scopes ?? [
        "environment:" + change.environment_id,
      ],
    });
  }
}
