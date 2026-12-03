import { hasRole, scopePath, type AccessGrant } from "@nsgfw/model/access";
import { scopeNodes } from "./access.js";
import type { Writable } from "node:stream";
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

// Hash exactly what PostgreSQL stores and returns to the verifier: a uuid
// column returns lower case, and text cannot keep a lone UTF-16 surrogate
// (the driver sends U+FFFD in its place).
function stored(value: string) {
  return value.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    "�",
  );
}

async function append(trx: Db, events: AuditEvent[]) {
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
      tenantId: stored(event.tenantId),
      actorId: stored(event.actorId),
      actor: stored(event.actor),
      kind: stored(event.kind),
      action: stored(event.action),
      subject: stored(event.subject),
      reason: stored(event.reason),
      result: stored(event.result),
      setId: event.setId?.toLowerCase() ?? null,
      ticket: event.ticket ? stored(event.ticket) : null,
      scopes: [
        ...new Set(
          (event.scopes.length ? event.scopes : ["instance"]).map(stored),
        ),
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

/** Append inside a worker transaction; the delivery loop emits the entries. */
export async function appendAudit(trx: Db, events: AuditEvent[]) {
  if (events.length) await append(trx, events);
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
export async function flushAuditStdout(
  db: Db,
  output: Writable = process.stdout,
) {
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
        // Writable reports a failed write to its callback and then emits an error.
        // Keep the listener until both notifications have had a chance to run.
        const onError = (error: Error) => {
          reject(error);
        };
        output.once("error", onError);
        try {
          output.write(
            rows.map((r) => JSON.stringify(r) + "\n").join(""),
            (error) => {
              if (error) {
                setImmediate(() => output.off("error", onError));
                reject(error);
              } else {
                output.off("error", onError);
                resolve();
              }
            },
          );
        } catch (error) {
          output.off("error", onError);
          reject(
            error instanceof Error ? error : new Error("Audit output failed."),
          );
        }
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

export async function requireAuditRuntime(
  db: Db,
  worker = false,
  servesApi = !worker,
) {
  const { rows } = await sql<{
    safe: boolean;
  }>`select audit_runtime_is_safe(current_user)
    and audit_bearer_runtime_is_safe(current_user, ${servesApi}::boolean)
    and has_table_privilege(current_user, 'audit_verification', 'SELECT')
    and has_column_privilege(current_user, 'audit_verification', 'request_id', 'UPDATE')
    and not exists (select from pg_roles r where pg_has_role(current_user,r.oid,'SET') and (
      has_table_privilege(r.oid,'audit_verification','INSERT,DELETE,TRUNCATE,TRIGGER,REFERENCES,MAINTAIN')
      or has_any_column_privilege(r.oid,'audit_verification','INSERT,REFERENCES')
      or has_column_privilege(r.oid,'audit_verification','singleton','UPDATE')
      or (not ${worker}::boolean and exists (
        select from unnest(array['checked_at','through_id','checked','broken_id','recovery_id','anchor_id','anchor_hash']) c
        where has_column_privilege(r.oid,'audit_verification', c,'UPDATE')
      ))
    ))
    and (not ${worker}::boolean or not exists (
      select from unnest(array['checked_at','through_id','checked','broken_id','recovery_id','anchor_id','anchor_hash']) c
      where not has_column_privilege(current_user, 'audit_verification', c, 'UPDATE')
    )) as safe`.execute(db);
  if (!rows[0]?.safe)
    throw new Error(
      "Audit writers require a non-owner database role with the audit, verification and bearer grants for its process role.",
    );
}

export function flushBearerDenials(db: Db) {
  return auditTransaction(db, async (trx, record) => {
    await sql`select pg_advisory_xact_lock(1314080582,87)`.execute(trx);
    const { rows } = await sql<{
      tenant_id: string;
      object_id: string;
      hour: Date;
      attempts: string;
    }>`
      delete from bearer_denial where (hour,tenant_id,object_id) in
      (select hour,tenant_id,object_id from bearer_denial where hour < date_trunc('hour',statement_timestamp(),'UTC')
       order by hour,tenant_id,object_id limit 100)
      returning tenant_id,object_id,hour,attempts`.execute(trx);
    for (const row of rows)
      record({
        tenantId: row.tenant_id,
        actorId: row.object_id,
        actor: row.object_id,
        kind: "denied",
        action: "bearerNoRole",
        subject: "REST API",
        reason: `${row.attempts} denied requests during the UTC hour starting ${row.hour.toISOString()}`,
        result: "noAccess",
        scopes: ["instance"],
      });
  });
}

export function startAuditDelivery(db: Db) {
  let pending: Promise<void> | undefined;
  function tick() {
    pending ??= flushBearerDenials(db)
      .catch(() => {
        console.error(
          "Bearer denial summaries delayed. Pending counts will be retried.",
        );
      })
      .then(() => flushAuditStdout(db))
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
// The finding keys and the assignment of a Pre-check waiver confirm a guessed
// Azure assignment ID, so only instance readers see or search them.
const waiverActions = ["waivePolicyFinding", "withdrawPolicyWaiver"];
const waiverDetails = ["keys", "key", "assignmentId", "replaced"];
function readableWaiverResult(result: string) {
  try {
    const value = JSON.parse(result) as Record<string, unknown>;
    return JSON.stringify(
      Object.fromEntries(
        Object.entries(value).filter(
          ([field]) => !waiverDetails.includes(field),
        ),
      ),
    );
  } catch {
    return "";
  }
}
// The Scopes whose entries a reader sees; undefined for a reader in the instance Scope.
async function readableScopes(db: Db, tenant: string, grants: AccessGrant[]) {
  if (hasRole(grants, "viewer", ["instance"])) return undefined;
  const tree = await scopeNodes(db, tenant);
  const scopes = [...tree.keys()].filter((key) =>
    hasRole(grants, "viewer", scopePath(tree, key)),
  );
  if (hasRole(grants, "admin")) scopes.push("instance");
  return scopes;
}
// The Change sets whose Commit entry the reader sees in the audit log, so the
// Versions page shows the same Commits (ADR 0012); undefined for an instance reader.
export async function readableCommitSets(
  db: Db,
  tenant: string,
  grants: AccessGrant[],
) {
  const scopes = await readableScopes(db, tenant, grants);
  if (!scopes) return undefined;
  const rows = await db
    .selectFrom("audit_entry")
    .select("setId")
    .distinct()
    .where("tenantId", "=", tenant)
    .where("kind", "in", ["commits", "emergencyCommits"])
    .where("action", "in", ["commit", "emergencyCommit"])
    .where("result", "=", "success")
    .where(sql<boolean>`scopes && ${scopes}::text[]`)
    .execute();
  return new Set(rows.flatMap((r) => (r.setId ? [r.setId] : [])));
}
export async function auditHistory(
  db: Db,
  tenant: string,
  filter: AuditFilter,
  grants: AccessGrant[],
) {
  let query = db.selectFrom("audit_entry").where("tenantId", "=", tenant);
  const scopes = await readableScopes(db, tenant, grants);
  const instance = !scopes;
  if (scopes) query = query.where(sql<boolean>`scopes && ${scopes}::text[]`);
  if (filter.q) {
    const needle = filter.q.toLowerCase();
    const result = instance
      ? sql`result`
      : sql`case when action=any(${waiverActions}::text[]) then (result::jsonb-${waiverDetails}::text[])::text else result end`;
    query = query.where(
      sql<boolean>`position(${needle} in lower(concat_ws(' ', actor,"actorId",action,subject,reason,ticket,${result}))) > 0`,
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
    entries: entries
      .slice(0, 50)
      .map((e) =>
        instance || !waiverActions.includes(e.action)
          ? e
          : { ...e, result: readableWaiverResult(e.result) },
      ),
    next: entries.length > 50 ? (entries[49]?.id ?? null) : null,
  };
}

export async function changeSetScopes(db: Db, setId: string) {
  const { rows } = await sql<{
    scope: string;
  }>`select distinct unnest(scopes) as scope
    from audit_entry where "setId"=${setId}::uuid and kind='changeSets' and result='success'`.execute(
    db,
  );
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

/** Resolve associations from the caller's own domain records, including for rejected requests. */
export async function failedMutationContext(
  db: Db,
  tenant: string,
  actor: string,
  changeSet: boolean,
  requestedSet: string | undefined,
  target: { environmentId: string; subnetId?: string } | undefined,
) {
  let setId: string | null = null;
  if (changeSet) {
    if (requestedSet) {
      const set = await db
        .selectFrom("change_set as s")
        .select("id")
        .where("id", "=", requestedSet)
        .where("tenant_id", "=", tenant)
        .where(
          sql<boolean>`(s.owner_id=${actor} or exists(select from change_set_coeditor where set_id=s.id and editor_id=lower(${actor})))`,
        )
        .executeTakeFirst();
      setId = set?.id ?? null;
    } else {
      const pointer = await db
        .selectFrom("current_change_set")
        .select("set_id")
        .where("tenant_id", "=", tenant)
        .where("owner_id", "=", actor)
        .executeTakeFirst();
      setId = pointer?.set_id ?? null;
    }
  }
  const scopes = setId ? await changeSetScopes(db, setId) : [];
  if (target) {
    const { rows } = await sql<{ id: string; vnet: string | null }>`select e.id,
      (select s->>'vnetId' from jsonb_array_elements(n.snapshot->'subnets') s
       where lower(s->>'id')=lower(${target.subnetId ?? null}::text) limit 1) as vnet
      from environment e left join network_observation n on n.environment_id=e.id
      where e.tenant_id=${tenant} and e.id=${target.environmentId}::uuid`.execute(
      db,
    );
    const env = rows[0];
    if (env) scopes.push("environment:" + env.id);
    if (env?.vnet) scopes.push("vnet:" + env.vnet);
  }
  return { setId, scopes };
}
