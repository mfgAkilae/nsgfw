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
    where w.legacy_settle is null and not job.write_order_recorded and w.retry_started_at is null and w.attempts=0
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
    from arm_resource_write w join arm_deployment job using(environment_id,version)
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
  const waits = writeWaitQuery(
    tenant,
    environmentId,
    version,
    sql`${writeIds}::text[]`,
    includeSuperseded,
  );
  const { rows } =
    await sql<ArmWriteWait>`select "writeId","dependencyId","dependencyVersion","dependencyStatus","dependencyError",
    wait,seconds,"readyAt",crossings from (${waits}) active`.execute(db);
  return rows;
}

// Both the worker and the scoped REST read use the same active barrier and deadline.
export function writeWaitQuery(
  tenant: string,
  environmentId: string | RawBuilder<unknown>,
  version: number | RawBuilder<unknown>,
  writeIds: RawBuilder<unknown>,
  includeSuperseded = false,
) {
  return sql<ArmWriteWait>`select w.id as "writeId",dep.id as "dependencyId",
    case when dep."peerEnvironment" is not null then p.version when dep.id is not null then coalesce(dep.version,w.version) end as "dependencyVersion",
    case when dep."legacyConfirmedAt" is not null then 'confirmed' else p.status end as "dependencyStatus",
    dep."peerEnvironment",dep."peerResource",p.error as "dependencyError",coalesce(dep.wait,case when dep.seconds=0 then 'succeeded' else 'settle' end) as wait,
    dep.seconds,deadline.at as "readyAt",coalesce(dep.crossings,'[]'::jsonb) as crossings
    from arm_resource_write w join arm_deployment job using(environment_id,version)
    join environment e on e.id=w.environment_id
    cross join lateral (
      select edge.*, (witness->>'confirmedAt')::timestamptz as "legacyConfirmedAt"
      from jsonb_array_elements(w.dependencies) witness cross join lateral jsonb_to_record(witness) edge(id text,version int,seconds int,wait text,crossings jsonb,"peerEnvironment" uuid,"peerResource" text,"peerTarget" jsonb)
      union all select null,null,b.seconds,'settle',null,null,null,null,b."confirmedAt"
        from jsonb_to_record(w.legacy_settle) b(seconds int,"confirmedAt" timestamptz) where b.seconds is not null
      union all select null,null,l.seconds,'settle',null,null,null,null,w.due_at-l.seconds*interval '1 second'
        from (${legacy}) l
    ) dep
    left join lateral (select prior.version,prior.status,prior.error,prior.confirmed_at,prior.succeeded_at
      from arm_resource_write prior where prior.id=dep.id and
        (case when dep."peerEnvironment" is null then prior.version=coalesce(dep.version,w.version)
          else prior.environment_id=dep."peerEnvironment" end)
      order by prior.version desc limit 1) p on true
    left join peer_write_confirmation proof on proof.environment_id=dep."peerEnvironment"
      and proof.resource=dep."peerResource" and proof.target_hash=sha256(convert_to(dep."peerTarget"::text,'UTF8'))
    cross join lateral (select coalesce(dep."legacyConfirmedAt",case when dep."peerEnvironment" is not null then proof.confirmed_at when p.status='confirmed' and p.confirmed_at is not null
      then coalesce(p.succeeded_at,p.confirmed_at) end) as at) success
    cross join lateral (select case when success.at is not null then
      greatest(success.at,job.settle_from)+dep.seconds*interval '1 second' end as at) deadline
    where e.tenant_id=${tenant} and w.environment_id=${environmentId} and w.version=${version}
      and w.id=any(${writeIds}) and (w.status in ('pending','inflight') or (
        ${includeSuperseded} and w.status='superseded') or
        (w.status='failed' and w.error='Dependency failed.' and w.retry_started_at is null))
      and (deadline.at is null or (dep.seconds>0 and deadline.at>statement_timestamp()))
    order by w.position,dep.id,dep.version`;
}

/** The kind of a row that stands for a member-step barrier (issue 221). It
 * writes nothing to Azure. */
export const memberBarrier = "memberBarrier";

/** A member-step barrier waits only for writes to succeed. Confirm it as of
 * the latest of them, so the writes after it wait their Settle time from
 * there, from settle_from after a worker restart too, as their edges did. */
export function confirmMemberBarriers(
  tenant: string,
  environmentId: string,
  version: number,
  ids: readonly string[],
) {
  return sql`update arm_resource_write b set status='confirmed',confirmed_at=statement_timestamp(),
      succeeded_at=coalesce(s.at,statement_timestamp())
    from (select b.version,b.id,max(success.at) as at,bool_and(dep.id is null or success.at is not null) as done
      from arm_resource_write b join environment e on e.id=b.environment_id
      left join lateral jsonb_to_recordset(b.dependencies) dep(id text,version int,"confirmedAt" timestamptz,
        "peerEnvironment" uuid,"peerResource" text,"peerTarget" jsonb) on true
      left join lateral (select prior.status,prior.confirmed_at,prior.succeeded_at from arm_resource_write prior where prior.id=dep.id and
        (case when dep."peerEnvironment" is null then prior.version=coalesce(dep.version,b.version)
          else prior.environment_id=dep."peerEnvironment" end)
        order by prior.version desc limit 1) p on true
      left join peer_write_confirmation proof on proof.environment_id=dep."peerEnvironment"
        and proof.resource=dep."peerResource" and proof.target_hash=sha256(convert_to(dep."peerTarget"::text,'UTF8'))
      cross join lateral (select coalesce(dep."confirmedAt",case when dep."peerEnvironment" is not null then proof.confirmed_at
        when p.status='confirmed' and p.confirmed_at is not null then coalesce(p.succeeded_at,p.confirmed_at) end) as at) success
      where e.tenant_id=${tenant} and b.environment_id=${environmentId} and b.version=${version}
        and b.kind=${memberBarrier} and b.status='pending' and b.id=any(${ids}::text[])
      group by b.version,b.id) s
    where (b.version,b.id)=(s.version,s.id) and b.environment_id=${environmentId} and s.done
    returning b.id`;
}

/** In the scheduler and worker this expression is correlated with Deployment d.
 * A local chain whose root is waiting for a peer also releases the lease. */
export function onlyPeerWork(tenant: string) {
  const waits = writeWaitQuery(
    tenant,
    sql`d.environment_id`,
    sql`d.version`,
    sql`array(select id from local_work)`,
  );
  return sql`(with recursive local_work as materialized (
    select id,status,dependencies from arm_resource_write local where
      (local.environment_id,local.version)=(d.environment_id,d.version) and local.id not like 'overwrite/%'
  ), held(id) as (
    select a."writeId" from (${waits}) a where a."peerEnvironment" is not null and a."readyAt" is null
    union select w.id from local_work w join held h on exists(
      select from jsonb_array_elements(w.dependencies) witness cross join lateral jsonb_to_record(witness) edge(id text,version int,"peerEnvironment" uuid)
      where edge."peerEnvironment" is null and coalesce(edge.version,d.version)=d.version and edge.id=h.id)
    where w.status='pending'
  ) select exists(select from held) and not exists(select from local_work w where
    w.status in ('inflight','failed','uncertain') or (w.status='pending' and not exists(select from held where id=w.id))))`;
}

// An accepted PUT outlives its lease. A newer Commit may remove the pairing.
export const pendingPeerReplan = sql`exists(select from arm_resource_write old where
  (old.version,old.id)=((d.replan_hold->>'version')::int,d.replan_hold->>'id') and old.status in ('inflight','uncertain')
  and not exists(select from version_commit c join change_set s on s.id=c.set_id join environment owner on owner.tenant_id=s.tenant_id
    where owner.id=d.environment_id and c.number>(d.replan_hold->>'planVersion')::int))`;
