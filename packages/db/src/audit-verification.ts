import { sql, type Kysely } from "kysely";
import { auditHash } from "./audit-log.js";
import { lockAccess, sessionGrants, type AccessActor } from "./access.js";
import { hasRole } from "@nsgfw/model/access";
import type { AuditChainHealth } from "@nsgfw/model";
import type { Database } from "./index.js";

type Db = Kysely<Database>;
export interface AuditVerificationTable {
  singleton: boolean;
  request_id: string | null;
  checked_at: Date | null;
  through_id: string;
  checked: string;
  broken_id: string | null;
  recovery_id: string | null;
  anchor_id: string;
  anchor_hash: string | null;
}

async function tailId(db: Db) {
  const tail = await db
    .selectFrom("audit_entry")
    .select("id")
    .orderBy("id", "desc")
    .limit(1)
    .executeTakeFirst();
  return tail?.id ?? "0";
}

function page(db: Db, after: string, through: string, limit: number) {
  return db
    .selectFrom("audit_entry")
    .selectAll()
    .where("id", ">", after)
    .where("id", "<=", through)
    .orderBy("id")
    .limit(limit);
}

export interface AuditCursor {
  after?: string;
  afterHash?: string;
  through?: string;
  limit?: number;
}

export function collectAudit(db: Db, cursor: AuditCursor) {
  const { after = "0", afterHash, limit = 200 } = cursor;
  return db
    .transaction()
    .setIsolationLevel("repeatable read")
    .execute(async (trx) => {
      // #65 allocates IDs under the append lock, held to commit. A visible tail
      // therefore bounds a committed prefix even if another append is in flight.
      const tail = await tailId(trx);
      const through = cursor.through ?? tail;
      if (BigInt(through) > BigInt(tail) || BigInt(after) > BigInt(through))
        return null;
      if (afterHash) {
        const anchor = await trx
          .selectFrom("audit_entry")
          .select("hash")
          .where("id", "=", after)
          .executeTakeFirst();
        if (anchor?.hash !== afterHash) return null;
      }
      const entries = await page(trx, after, through, limit + 1).execute();
      return {
        entries: entries.slice(0, limit),
        through,
        more: entries.length > limit,
      };
    });
}

const state = (db: Db) =>
  db.selectFrom("audit_verification").where("singleton", "=", true);
export async function auditChainHealth(db: Db): Promise<AuditChainHealth> {
  const row = await state(db).selectAll().executeTakeFirstOrThrow();
  return {
    status: row.broken_id ? "broken" : row.checked_at ? "intact" : "unverified",
    pending: row.request_id !== null,
    checkedAt: row.checked_at?.toISOString() ?? null,
    through: row.through_id,
    checked: row.checked,
    brokenId: row.broken_id,
    recoveryId: row.recovery_id,
  };
}

export function requestAuditVerification(
  db: Db,
  tenant: string,
  actor: AccessActor,
) {
  return db
    .transaction()
    .setIsolationLevel("read committed")
    .execute(async (trx) => {
      await lockAccess(trx);
      if (
        !hasRole(await sessionGrants(trx, tenant, actor), "admin", ["instance"])
      )
        return false;
      await trx
        .updateTable("audit_verification")
        .set({ request_id: sql<string>`gen_random_uuid()` })
        .where("singleton", "=", true)
        .returning("singleton")
        .executeTakeFirstOrThrow();
      return true;
    });
}

export async function verifyAuditIfDue(db: Db) {
  const broken = await db
    .transaction()
    .setIsolationLevel("read committed")
    .execute(async (trx) => {
      // Only verifiers share this lock. Writers, collectors and requests remain live.
      const { acquired } = await trx
        .selectNoFrom(
          sql<boolean>`pg_try_advisory_xact_lock(1314080582, 86)`.as(
            "acquired",
          ),
        )
        .executeTakeFirstOrThrow();
      if (!acquired) return;
      const { request_id, due, through_id, anchor_id, anchor_hash } =
        await state(trx)
          .select([
            "request_id",
            "through_id",
            "anchor_id",
            "anchor_hash",
            sql<boolean>`checked_at is null or (checked_at at time zone 'UTC')::date < (now() at time zone 'UTC')::date`.as(
              "due",
            ),
          ])
          .executeTakeFirstOrThrow();
      if (!request_id && !due) return;
      const tail = await tailId(trx);
      // An entry seen during a previous run must still exist, even when that run found a break.
      const through = BigInt(tail) < BigInt(through_id) ? through_id : tail;
      let after = "0",
        checked = 0n;
      let previous: string | null = null,
        brokenId: string | null = null,
        recoveryId: string | null = null;
      while (after !== through && !brokenId) {
        const rows = await page(trx, after, through, 500)
          // PostgreSQL stores microseconds. The v1 writer hashes milliseconds.
          .select(
            sql<boolean>`isfinite("timestamp") and date_trunc('milliseconds', "timestamp") = "timestamp"`.as(
              "canonicalTime",
            ),
          )
          .execute();
        if (!rows.length) {
          brokenId = String(checked + 1n);
          break;
        }
        for (const row of rows) {
          checked++;
          if (
            row.id !== String(checked) ||
            row.previousHash !== previous ||
            (row.id === anchor_id && row.hash !== anchor_hash) ||
            !row.canonicalTime ||
            !(
              row.timestamp instanceof Date &&
              Number.isFinite(row.timestamp.getTime())
            ) ||
            row.hash !==
              auditHash({ ...row, timestamp: row.timestamp.toISOString() })
          ) {
            brokenId = row.id;
            break;
          }
          // A recovered database continues from its restored tail. The other
          // branch lives in the external export. Even recovery must link locally.
          if (row.kind === "recovery") recoveryId = row.id;
          previous = row.hash;
          after = row.id;
        }
      }
      await trx
        .updateTable("audit_verification")
        .where("singleton", "=", true)
        .set({
          checked_at: sql<Date>`clock_timestamp()`,
          checked: String(checked),
          through_id: through,
          broken_id: brokenId,
          recovery_id: recoveryId,
          ...(!brokenId && { anchor_id: through, anchor_hash: previous }),
          // A request committed during our scan needs another pass over its own tail.
          request_id: sql`case when request_id is not distinct from ${request_id}::uuid then null else request_id end`,
        })
        .execute();
      return brokenId;
    });
  if (broken)
    console.error(
      JSON.stringify({ event: "auditChainBroken", entryId: broken }),
    );
}
