import { recoveryStatus } from "./instance-recovery.js";
import { scopePath } from "@nsgfw/model/access";
import type { Transaction } from "kysely";
import {
  freshAdmin,
  lockAccess,
  scopeNodes,
  type SessionActor,
} from "./access.js";
import { auditTransaction, type AuditEvent } from "./audit-log.js";

import { sql, type Kysely } from "kysely";
import type { Database } from "./index.js";
import type { ApprovalLevel } from "./commit-policy.js";

export async function scopeApprovalLevels(
  db: Kysely<Database>,
  tenant: string,
) {
  const { rows } = await sql<{ scope: string; level: ApprovalLevel }>`
    select scope, level from scope_approval_level where tenant_id=${tenant}
    union all select 'instance', approval_level from instance_commit_policy where singleton
  `.execute(db);
  return new Map(rows.map(({ scope, level }) => [scope, level]));
}

export function effectiveApprovalLevel(
  levels: ReadonlyMap<string, ApprovalLevel>,
  path: readonly string[],
) {
  for (const scope of path) {
    const level = levels.get(scope);
    if (level !== undefined) return level;
  }
  const fallback = levels.get("instance");
  if (fallback === undefined)
    throw new Error("Missing instance Approval level");
  return fallback;
}

type Admin = SessionActor & { name: string };
export interface ScopedLevelIntent {
  scope: string;
  level: ApprovalLevel | null;
  policySnapshot: string;
}
export function setScopedLevel(
  db: Kysely<Database>,
  tenant: string,
  actor: Admin,
  scope: string,
  level: ApprovalLevel | null,
) {
  return auditTransaction(db, async (trx, record) => {
    return applyScopedLevel(trx, record, tenant, actor, scope, level);
  });
}
export async function applyScopedLevel(
  trx: Transaction<Database>,
  record: (event: AuditEvent) => void,
  tenant: string,
  actor: Admin,
  scope: string,
  level: ApprovalLevel | null,
  expected?: ScopedLevelIntent,
) {
  if ((await recoveryStatus(trx, "share")).mode !== "normal")
    return { status: 409 } as const;
  await lockAccess(trx, true);
  const path = scopePath(await scopeNodes(trx, tenant), scope);
  if (path.length < 2) return { status: 403 } as const;
  await trx
    .selectFrom("auth_session")
    .select("session_hash")
    .where("session_hash", "=", actor.sessionHash)
    .where("tenant_id", "=", tenant)
    .where("object_id", "=", actor.id)
    .forShare()
    .executeTakeFirst();
  const levels = await scopeApprovalLevels(trx, tenant);
  const before = effectiveApprovalLevel(levels, path);
  const after = level ?? effectiveApprovalLevel(levels, path.slice(1));
  const rank = { none: 0, approver: 1, "four-eyes": 2 };
  const authority = rank[after] < rank[before] ? path.slice(1) : path;
  const { rows: versions } = await sql<{
    scope: string;
    version: string;
  }>`select scope,xmin::text as version from scope_approval_level where tenant_id=${tenant} and scope=any(${path}::text[])
    union all select 'instance',xmin::text from instance_commit_policy where singleton`.execute(
    trx,
  );
  const generations = new Map(versions.map((row) => [row.scope, row.version]));
  const policySnapshot = JSON.stringify(
    path.map((key) => [key, levels.get(key), generations.get(key)]),
  );
  if (expected && expected.policySnapshot !== policySnapshot)
    return { status: 409 } as const;
  const mutation =
    level === null
      ? sql`delete from scope_approval_level using fresh where tenant_id=${tenant} and scope=${scope} returning 1`
      : sql`insert into scope_approval_level(tenant_id,scope,level) select ${tenant},${scope},${level} from fresh
      on conflict(tenant_id,scope) do update set level=excluded.level where scope_approval_level.level<>excluded.level returning 1`;
  const {
    rows: [result],
  } = await sql<{ authorized: boolean; fresh: boolean; changed: boolean }>`
    with ${freshAdmin(tenant, actor, authority)}, changed as (${mutation})
    select exists(select from authorized) as authorized,exists(select from fresh) as fresh,exists(select from changed) as changed`.execute(
    trx,
  );
  if (!result?.authorized) return { status: 403 } as const;
  if (!result.fresh)
    return { status: 428, intent: { scope, level, policySnapshot } } as const;
  if (result.changed)
    record({
      tenantId: tenant,
      actorId: actor.id,
      actor: actor.name,
      kind: "settings",
      action: "setApprovalLevel",
      subject: scope,
      reason: before + " → " + after + (level === null ? " (inherited)" : ""),
      scopes: [scope],
      result: "success",
    });
  return { status: 204 } as const;
}
