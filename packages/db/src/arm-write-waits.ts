import { sql, type Kysely, type RawBuilder } from "kysely";
import type { WriteEdge } from "@nsgfw/engine";
import type { Database } from "./index.js";

export interface ArmWriteWait {
  writeId: string;
  /** Pre-020 inherited deadlines did not record the predecessor identity. */
  dependencyId: string | null;
  dependencyVersion: number | null;
  dependencyStatus:
    | "pending"
    | "inflight"
    | "uncertain"
    | "confirmed"
    | "failed"
    | "superseded"
    | null;
  dependencyError: string | null;
  wait: WriteEdge["wait"];
  seconds: number;
  readyAt: Date | null;
  crossings: WriteEdge["crossings"];
}

// Older plans stored the deadline inherited from an earlier Version in due_at
// alone. Recognize the old millisecond timestamp plus its Version's pinned
// duration. The original predecessor identity cannot be recovered reliably.
const legacy = sql`select max(t.seconds)::int seconds
    from (values ('settleSeconds',10),('privateEndpointSettleSeconds',30)) setting(id,fallback)
    cross join lateral (select coalesce((select (f.value::text)::int from version_fact f
      where f.kind='setting' and f.id=setting.id and f.first_version<=w.version
      and (f.end_version is null or f.end_version>w.version)),setting.fallback) seconds) t
    where w.legacy_settle is null and not d.write_order_recorded and w.retry_started_at is null and w.attempts=0
      and w.due_at=date_trunc('milliseconds',w.due_at)
      and exists(select from arm_resource_write old join environment peer on peer.id=old.environment_id
        where peer.tenant_id=e.tenant_id and old.version<=w.version and old.status='confirmed'
        and old.confirmed_at>=w.due_at-t.seconds*interval '1 second'
        and old.confirmed_at<w.due_at-t.seconds*interval '1 second'+interval '1 millisecond')
    having count(*)>0`;

// Preserve an original pre-020 due_at before a retry or backoff replaces it.
export async function recordLegacySettle(
  db: Kysely<Database>,
  env: string,
  version: number,
) {
  await sql`with inherited as (select w.version,w.id,
      jsonb_build_object('seconds',l.seconds,'confirmedAt',w.due_at-l.seconds*interval '1 second') as barrier
    from arm_resource_write w join arm_deployment d using(environment_id,version)
    join environment e on e.id=w.environment_id cross join lateral (${legacy}) l
    where w.environment_id=${env} and w.version=${version} and (w.status='pending' or (w.status='failed' and w.error='Dependency failed.')))
    update arm_resource_write w set legacy_settle=i.barrier from inherited i
    where (w.version,w.id)=(i.version,i.id)`.execute(db);
}

/** The caller supplies the pending writes visible to its viewer. The worker
 * reads the same barriers again after each write, including within a sweep. */
export async function armWriteWaits(
  db: Kysely<Database>,
  tenant: string,
  environmentId: string,
  version: number,
  writeIds: readonly string[],
  includeSuperseded = false,
) {
  if (!writeIds.length) return [];
  const { rows } = await writeWaitQuery(
    tenant,
    environmentId,
    version,
    sql`${writeIds}::text[]`,
    includeSuperseded,
  ).execute(db);
  return rows;
}

// Both the worker and the scoped REST read use the same active barrier and deadline.
export function writeWaitQuery(
  tenant: string,
  environmentId: string,
  version: number,
  writeIds: RawBuilder<unknown>,
  includeSuperseded = false,
) {
  return sql<ArmWriteWait>`select w.id as "writeId",dep.id as "dependencyId",
    case when dep.id is not null then coalesce(dep.version,w.version) end as "dependencyVersion",
    case when dep."legacyConfirmedAt" is not null then 'confirmed' else p.status end as "dependencyStatus",
    p.error as "dependencyError",coalesce(dep.wait,case when dep.seconds=0 then 'succeeded' else 'settle' end) as wait,
    dep.seconds,deadline.at as "readyAt",coalesce(dep.crossings,'[]'::jsonb) as crossings
    from arm_resource_write w join arm_deployment d using(environment_id,version)
    join environment e on e.id=w.environment_id
    cross join lateral (
      select edge.*,null::timestamptz as "legacyConfirmedAt"
      from jsonb_to_recordset(w.dependencies) edge(id text,version int,seconds int,wait text,crossings jsonb)
      union all select null,null,b.seconds,'settle',null,b."confirmedAt"
        from jsonb_to_record(w.legacy_settle) b(seconds int,"confirmedAt" timestamptz) where b.seconds is not null
      union all select null,null,l.seconds,'settle',null,w.due_at-l.seconds*interval '1 second'
        from (${legacy}) l
    ) dep
    left join arm_resource_write p on (p.version,p.id)=(coalesce(dep.version,w.version),dep.id)
    cross join lateral (select coalesce(dep."legacyConfirmedAt",case when p.status='confirmed' and p.confirmed_at is not null
      then coalesce(p.succeeded_at,p.confirmed_at) end) as at) success
    cross join lateral (select case when success.at is not null then
      greatest(success.at,d.settle_from)+dep.seconds*interval '1 second' end as at) deadline
    where e.tenant_id=${tenant} and w.environment_id=${environmentId} and w.version=${version}
      and w.id=any(${writeIds}) and (w.status in ('pending','inflight') or (
        ${includeSuperseded} and w.status='superseded') or
        (w.status='failed' and w.error='Dependency failed.' and w.retry_started_at is null))
      and (deadline.at is null or (dep.seconds>0 and deadline.at>statement_timestamp()))
    order by w.position,dep.id,dep.version`;
}
