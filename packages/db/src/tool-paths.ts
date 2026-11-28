import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { sql, type Kysely } from "kysely";
import type { Flow } from "@nsgfw/engine";
import { adminToolPathsSchema, type ToolPath } from "@nsgfw/model";
import type { Database } from "./index.js";
import { auditTransaction } from "./audit-log.js";
import { lockAccess, sessionGrants, type AccessActor } from "./access.js";
import { hasRole } from "@nsgfw/model/access";
import { approvalLevel } from "./commit-policy.js";

type Db = Kysely<Database>;
export async function readToolPaths(db: Db, tenant: string) {
  const result = await sql<{
    revision: number;
    additions: ToolPath[];
  }>`select revision, additions from admin_tool_paths where tenant_id=${tenant}`.execute(
    db,
  );
  // PostgreSQL jsonb sorts object keys. Parse both sources to use the same flow representation.
  return adminToolPathsSchema.parse(
    result.rows[0] ?? { revision: 0, additions: [] },
  );
}

export function reviewToolPaths(
  setId: string,
  revision: number,
  policy: Awaited<ReturnType<typeof readToolPaths>>,
  deployment: readonly Flow[],
) {
  const paths = [...deployment, ...policy.additions];
  const reviewKey = createHash("sha256")
    .update(JSON.stringify([setId, revision, policy.revision, paths]))
    .digest("hex");
  return { reviewKey, paths };
}

export function setToolPaths(
  db: Db,
  tenant: string,
  actor: AccessActor & { name: string },
  revision: number,
  additions: ToolPath[],
) {
  return auditTransaction(db, async (trx, record) => {
    await lockAccess(trx);
    // Wait for any publisher before checking the remaining Session and group lifetime.
    await approvalLevel(trx, true);
    if (
      !hasRole(await sessionGrants(trx, tenant, actor), "admin", ["instance"])
    )
      return { status: 403, body: { reason: "instanceAdminRequired" } };
    const current = await readToolPaths(trx, tenant);
    if (isDeepStrictEqual(current.additions, additions))
      return { status: 200, body: current };
    if (current.revision !== revision)
      return { status: 409, body: { reason: "toolPathsChanged" } };
    const next = revision + 1;
    await sql`insert into admin_tool_paths (tenant_id,revision,additions) values(${tenant},${next},${JSON.stringify(additions)}::jsonb)
      on conflict (tenant_id) do update set revision=excluded.revision, additions=excluded.additions`.execute(
      trx,
    );
    record({
      tenantId: tenant,
      actorId: actor.id,
      actor: actor.name,
      kind: "settings",
      action: "setToolPaths",
      subject: "Tool paths · " + String(next),
      reason: JSON.stringify({ before: current.additions, after: additions }),
      result: "success",
      scopes: ["instance"],
    });
    return { status: 200, body: { revision: next, additions } };
  });
}
