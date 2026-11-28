import { createHash } from "node:crypto";
import { sql, type Kysely, type Transaction } from "kysely";
import type { Database } from "./index.js";

import type { AuditEvent, AuditEntry } from "@nsgfw/model";
export type { AuditEvent, AuditEntry } from "@nsgfw/model";
export interface AuditTables {
  audit_entry: Omit<AuditEntry, "timestamp"> & { timestamp: Date };
  audit_stdout: { singleton: boolean; delivered: string };
}
type Db = Kysely<Database>;

// Hash v1 is the UTF-8 JSON encoding of this ordered tuple. IDs are decimal
// strings, time is ISO UTC with milliseconds, scopes are unique and sorted.
export function auditHash(e: Omit<AuditEntry, "hash">) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        "nsgfw-audit-v1",
        e.id,
        e.timestamp,
        e.tenantId,
        e.actorId,
        e.actor,
        e.kind,
        e.action,
        e.subject,
        e.reason,
        e.ticket,
        e.result,
        e.scopes,
        e.setId,
        e.previousHash,
      ]),
    )
    .digest("hex");
}

async function append(trx: Transaction<Database>, events: AuditEvent[]) {
  // Take this last, after domain locks. Read the committed tail in a new
  // READ COMMITTED statement after the lock, including for the genesis entry.
  await sql`select pg_advisory_xact_lock(1314080582, 65)`.execute(trx);
  const tail = await trx
    .selectFrom("audit_entry")
    .select(["id", "hash"])
    .orderBy("id", "desc")
    .limit(1)
    .executeTakeFirst();
  let id = BigInt(tail?.id ?? 0);
  let previousHash = tail?.hash ?? null;
  for (const event of events) {
    const timestamp = new Date();
    const entry = {
      ...event,
      id: String(++id),
      timestamp: timestamp.toISOString(),
      setId: event.setId ?? null,
      ticket: event.ticket || null,
      scopes: [
        ...new Set(event.scopes.length ? event.scopes : ["instance"]),
      ].sort(),
      previousHash,
    };
    const hash = auditHash(entry);
    await trx
      .insertInto("audit_entry")
      .values({ ...entry, timestamp, hash })
      .execute();
    previousHash = hash;
  }
}

export async function auditTransaction<T>(
  db: Db,
  work: (
    trx: Transaction<Database>,
    record: (event: AuditEvent) => void,
  ) => Promise<T> | T,
) {
  const events: AuditEvent[] = [];
  const result = await db
    .transaction()
    .setIsolationLevel("read committed")
    .execute(async (trx) => {
      const result = await work(trx, (e) => {
        events.push(e);
      });
      if (events.length) await append(trx, events);
      return result;
    });
  if (events.length) await flushAuditStdout(db).catch(reportDeliveryDelay);
  return result;
}

// Only committed rows are emitted. A crash after the write and before the
// checkpoint can repeat an entry. Its ID and hash allow deduplication.
export async function flushAuditStdout(db: Db) {
  await db
    .transaction()
    .setIsolationLevel("read committed")
    .execute(async (trx) => {
      const { delivered } = await trx
        .selectFrom("audit_stdout")
        .select("delivered")
        .where("singleton", "=", true)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const rows = await trx
        .selectFrom("audit_entry")
        .selectAll()
        .where("id", ">", delivered)
        .orderBy("id")
        .limit(100)
        .execute();
      const last = rows.at(-1);
      if (!last) return;
      await new Promise<void>((resolve, reject) => {
        process.stdout.write(
          rows.map((r) => JSON.stringify(r) + "\n").join(""),
          (error) => {
            if (error) reject(error);
            else resolve();
          },
        );
      });
      await trx
        .updateTable("audit_stdout")
        .set({ delivered: last.id })
        .where("singleton", "=", true)
        .execute();
    });
}

function reportDeliveryDelay() {
  console.error(
    "Audit stdout delivery delayed. Committed entries will be retried.",
  );
}

export async function requireAuditRuntime(db: Db) {
  const { rows } = await sql<{ safe: boolean }>`select
    has_table_privilege('audit_entry','SELECT') and has_table_privilege('audit_entry','INSERT')
    and not has_table_privilege('audit_entry','UPDATE,DELETE,TRUNCATE,TRIGGER')
    and not has_any_column_privilege('audit_entry','UPDATE')
    and has_table_privilege('audit_stdout','SELECT') and has_column_privilege('audit_stdout','delivered','UPDATE')
    and not exists (select from pg_namespace where nspname=current_schema() and pg_has_role(nspowner,'MEMBER'))
    and not exists (select from pg_class c join pg_namespace n on n.oid=c.relnamespace
      where n.nspname in (current_schema(),'pgboss') and c.relkind in ('r','p')
      and pg_has_role(c.relowner,'MEMBER')) as safe`.execute(db);
  if (!rows[0]?.safe)
    throw new Error(
      "Audit writers must use a non-owner database role with SELECT and INSERT on audit_entry.",
    );
}

export function startAuditDelivery(db: Db) {
  let pending: Promise<void> | undefined;
  function tick() {
    pending ??= flushAuditStdout(db)
      .catch(reportDeliveryDelay)
      .finally(() => {
        pending = undefined;
      });
  }
  tick();
  const timer = setInterval(tick, 5000).unref();
  return async () => {
    clearInterval(timer);
    await pending;
  };
}

export interface AuditFilter {
  q?: string;
  scope?: string;
  kind?: string;
  from?: string;
  to?: string;
  before?: string;
}
export async function auditHistory(
  db: Db,
  tenant: string,
  filter: AuditFilter,
) {
  let query = db.selectFrom("audit_entry").where("tenantId", "=", tenant);
  if (filter.q) {
    const needle = filter.q.toLowerCase();
    query = query.where(
      sql<boolean>`position(${needle} in lower(concat_ws(' ', actor,"actorId",action,subject,reason,ticket,result))) > 0`,
    );
  }
  if (filter.scope)
    query = query.where(sql<boolean>`${filter.scope} = any(scopes)`);
  if (filter.from)
    query = query.where("timestamp", ">=", new Date(filter.from));
  if (filter.to) query = query.where("timestamp", "<=", new Date(filter.to));
  const counts = await query
    .select(["kind", sql<number>`count(*)::integer`.as("count")])
    .groupBy("kind")
    .orderBy("kind")
    .execute();
  if (filter.kind) query = query.where("kind", "=", filter.kind);
  if (filter.before) query = query.where("id", "<", filter.before);
  const entries = await query
    .selectAll()
    .orderBy("id", "desc")
    .limit(51)
    .execute();
  return {
    counts,
    entries: entries.slice(0, 50),
    next: entries.length > 50 ? (entries[49]?.id ?? null) : null,
  };
}

export async function changeSetScopes(db: Db, setId: string) {
  const { rows } = await sql<{
    scope: string;
  }>`select distinct unnest(scopes) as scope
    from audit_entry where "setId"=${setId}::uuid`.execute(db);
  return rows.map((r) => r.scope);
}

export function zoneScopes(
  zones: readonly { id: string; environmentId: string; vnetId: string }[],
) {
  return zones.flatMap((z) => [
    "zone:" + z.id,
    "vnet:" + z.vnetId,
    "environment:" + z.environmentId,
  ]);
}
