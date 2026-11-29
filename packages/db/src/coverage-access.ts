import { recoveryStatus } from "./instance-recovery.js";
import { hasRole, type AccessRole } from "@nsgfw/model/access";
import { sql, type Kysely, type Transaction } from "kysely";
import { auditTransaction, type AuditEvent } from "./audit-log.js";
import { lockDraftAuthor } from "./draft-author.js";
import type { Database } from "./index.js";
import { lockAccess, sessionGrants, type AccessActor } from "./access.js";
import { lockDraftPublication } from "./effective-operations.js";

type Db = Kysely<Database>;
type ZoneIdentity = { id: string; environmentId: string; vnetId: string };

type CoverageMode = "read" | "existing" | "draft";
async function coverageAccess(
  db: Transaction<Database>,
  tenant: string,
  actor: AccessActor,
  mode: CoverageMode,
  snapshot: boolean,
  currentMembership: boolean,
) {
  if (!snapshot) await lockAccess(db);
  let grants = await sessionGrants(db, tenant, actor, currentMembership);
  if (!snapshot && hasRole(grants, mode === "read" ? "viewer" : "editor")) {
    if (mode === "draft") {
      await lockDraftAuthor(db, tenant, actor);
    } else {
      const preferences = db
        .selectFrom("user_preferences")
        .select("object_id")
        .where("tenant_id", "=", tenant)
        .where("object_id", "=", actor.id);
      await (
        mode === "read" ? preferences.forShare() : preferences.forNoKeyUpdate()
      ).executeTakeFirst();
    }
    await lockDraftPublication(db);
    grants = await sessionGrants(db, tenant, actor, currentMembership);
  }
  return coverageFromGrants(grants);
}
export function coverageFromGrants(
  grants: import("@nsgfw/model/access").AccessGrant[],
) {
  const instance = hasRole(grants, "viewer", ["instance"]);
  return {
    grants,
    instance,
    canReadZone: (zone: ZoneIdentity) => {
      if (instance) return true;
      // The Zone records its own parents. The same ID can have another parent
      // on the other side of a Version difference or in a retained Preview.
      const vnet = zone.vnetId.toLowerCase();
      const path = [
        "zone:" + zone.id,
        "vnet:" + vnet,
        "environment:" + zone.environmentId,
      ];
      const subscription = /^\/subscriptions\/([^/]+)\//.exec(vnet)?.[1];
      if (subscription) path.push("subscription:" + subscription);
      return hasRole(grants, "viewer", path);
    },
  };
}

export type CoverageAccess = Awaited<ReturnType<typeof coverageAccess>>;

export function withCoverage<T>(
  {
    db,
    tenant,
    actor,
    currentMembership = false,
    lockRecovery = false,
  }: {
    db: Db;
    tenant: string;
    actor: AccessActor;
    currentMembership?: boolean;
    lockRecovery?: boolean;
  },
  mode: CoverageMode,
  work: (
    trx: Transaction<Database>,
    access: CoverageAccess,
    record: (event: AuditEvent) => void,
  ) => Promise<T>,
) {
  const snapshot = mode === "read" && !("sessionHash" in actor);
  const run = (connection: Db) =>
    auditTransaction(connection, async (trx, record) => {
      if (snapshot)
        await sql`set transaction isolation level repeatable read`.execute(trx);
      if (lockRecovery) await recoveryStatus(trx, "share");
      const access = await coverageAccess(
        trx,
        tenant,
        actor,
        mode,
        snapshot,
        currentMembership,
      );
      return work(trx, access, record);
    });
  if (!snapshot) return run(db);
  // A collector may have no preferences privileges or owner row. Take the grant
  // lock on the pinned connection BEFORE starting its snapshot, so a revocation
  // already holding the exclusive lock is visible, along with one complete draft.
  return db.connection().execute(async (connection) => {
    await sql`select pg_advisory_lock_shared(1314080582,66)`.execute(
      connection,
    );
    try {
      return await run(connection);
    } finally {
      await sql`select pg_advisory_unlock_shared(1314080582,66)`.execute(
        connection,
      );
    }
  });
}
export function scopedRead<T>(
  db: Db,
  tenant: string,
  actor: AccessActor,
  required: AccessRole | "instance",
  read: (trx: Db, access: CoverageAccess) => Promise<T>,
  { currentMembership = false } = {},
) {
  const scope = { db, tenant, actor, currentMembership };
  return withCoverage(scope, "read", async (trx, access) => {
    if (
      required === "instance"
        ? !access.instance
        : !hasRole(access.grants, required)
    )
      return { status: 403 } as const;
    const body = await read(trx, access);
    return body === undefined
      ? ({ status: 404 } as const)
      : ({ status: 200, body } as const);
  });
}

/** Only published edits establish authorship beyond the personal Change set.
 * A later creation can reuse a deleted ID and starts a new Rule's authorship. */
export async function authoredRules(
  db: Db,
  tenant: string,
  actor: string,
  version: number,
) {
  const { rows } = await sql<{
    rule_id: string;
  }>`select distinct o.rule_id from rule_operation o
    join version_commit c on c.set_id=o.set_id and o.revision<=c.revision
    where c.number<=${version} and o.author_tenant=${tenant} and o.author_id=${actor} and o.verb in ('create','edit')
    and not exists (select 1 from rule_operation n join version_commit later on n.set_id=later.set_id
      and n.revision<=later.revision where n.rule_id=o.rule_id and n.verb='create'
      and later.number<=${version} and (later.number,n.revision)>(c.number,o.revision))`.execute(
    db,
  );
  return new Set(rows.map((row) => row.rule_id));
}
