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
 * reads the same barriers again after each write, including within a sweep.
 * Given the member-step barriers held at the start of its sweep, it does not
 * read the writes before them again for each write after them. */
export async function armWriteWaits(
  db: Kysely<Database>,
  tenant: string,
  environmentId: string,
  version: number,
  writeIds: readonly string[],
  includeSuperseded = false,
  held?: readonly HeldMemberBarrier[],
) {
  if (!writeIds.length) return [];
  const waits = writeWaitQuery(
    tenant,
    environmentId,
    version,
    sql`${writeIds}::text[]`,
    includeSuperseded,
    held,
  );
  const { rows } =
    await sql<ArmWriteWait>`select "writeId","dependencyId","dependencyVersion","dependencyStatus","dependencyError",
    wait,seconds,"readyAt",crossings from (${waits}) active`.execute(db);
  return rows;
}

const waiting = (includeSuperseded: boolean) =>
  sql`(w.status in ('pending','inflight') or (${includeSuperseded} and w.status='superseded') or
    (w.status='failed' and w.error='Dependency failed.' and w.retry_started_at is null))`;

// Both the worker and the scoped REST read use the same active barrier and deadline.
export function writeWaitQuery(
  tenant: string,
  environmentId: string | RawBuilder<unknown>,
  version: number | RawBuilder<unknown>,
  writeIds: RawBuilder<unknown>,
  includeSuperseded = false,
  held?: readonly HeldMemberBarrier[],
) {
  const barriers = held
    ? sql`select version,id,"peerEnvironment" from jsonb_to_recordset(${JSON.stringify(held)}::jsonb)
        h(version int,id text,"peerEnvironment" uuid)`
    : heldBarriers(
        environmentId,
        sql`select coalesce(dep.version,w.version),dep.id from arm_resource_write w
          cross join lateral jsonb_to_recordset(w.dependencies) dep(id text,version int,"peerEnvironment" uuid)
          where dep."peerEnvironment" is null and w.environment_id=${environmentId} and w.version=${version}
            and w.id=any(${writeIds}) and ${waiting(includeSuperseded)}`,
      );
  return sql<ArmWriteWait>`with held_barrier as materialized (${barriers})
    select w.id as "writeId",dep.id as "dependencyId",
    case when dep."peerEnvironment" is not null then p.version when dep.id is not null then coalesce(dep.version,w.version) end as "dependencyVersion",
    case when dep."legacyConfirmedAt" is not null then 'confirmed' else p.status end as "dependencyStatus",
    coalesce(dep."peerEnvironment",hold."peerEnvironment") as "peerEnvironment",dep."peerResource",p.error as "dependencyError",coalesce(dep.wait,case when dep.seconds=0 then 'succeeded' else 'settle' end) as wait,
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
    left join held_barrier hold on dep."peerEnvironment" is null and p.status='confirmed' and (hold.version,hold.id)=(p.version,dep.id)
    left join peer_write_confirmation proof on proof.environment_id=dep."peerEnvironment"
      and proof.resource=dep."peerResource" and proof.target_hash=sha256(convert_to(dep."peerTarget"::text,'UTF8'))
    cross join lateral (select coalesce(dep."legacyConfirmedAt",case when dep."peerEnvironment" is not null then proof.confirmed_at when p.status='confirmed' and p.confirmed_at is not null
      and hold.id is null then coalesce(p.succeeded_at,p.confirmed_at) end) as at) success
    cross join lateral (select case when success.at is not null then
      greatest(success.at,job.settle_from)+dep.seconds*interval '1 second' end as at) deadline
    where e.tenant_id=${tenant} and w.environment_id=${environmentId} and w.version=${version}
      and w.id=any(${writeIds}) and ${waiting(includeSuperseded)}
      and (deadline.at is null or (dep.seconds>0 and deadline.at>statement_timestamp()))
    order by w.position,dep.id,dep.version`;
}

/** The kind of a row that stands for a member-step barrier (issue 221). It
 * writes nothing to Azure. */
export const memberBarrier = "memberBarrier";

/** A confirmed member-step barrier that holds the writes after it again for a
 * write before it in another Environment. */
export interface HeldMemberBarrier {
  version: number;
  id: string;
  peerEnvironment: string;
}

// A barrier compares the target of each write before it in another
// Environment once, when it is confirmed. Like that write's edge, it then
// holds the writes after it while that resource has Drift or a write in
// flight there, or that Environment a Handover nobody confirmed (047). It
// does not compare the target again: the other Environment writes the next
// member step of the same network interface, after which an edge waited for
// good. Each barrier reads the writes before it once per query, not once per
// write after it, and only a barrier that a write still waiting refers to.
function heldBarriers(
  environmentId: string | RawBuilder<unknown>,
  referenced: RawBuilder<unknown>,
) {
  return sql`with referenced as materialized (select b.version,b.id,b.dependencies from arm_resource_write b
      where b.environment_id=${environmentId} and b.kind=${memberBarrier} and b.status='confirmed' and (b.version,b.id) in (${referenced}))
    select b.version,b.id,bad."peerEnvironment" from referenced b
    cross join lateral (select dep."peerEnvironment" from jsonb_to_recordset(b.dependencies) dep("peerEnvironment" uuid,"peerResource" text)
      where dep."peerEnvironment" in (select h.environment_id from recovery_handover h where h.confirmed_at is null)
        or (dep."peerEnvironment",dep."peerResource") in (select d.environment_id,d.resource_id from resource_drift d)
        or (dep."peerEnvironment",dep."peerResource") in (select active.environment_id,lower(active.resource_id)
          from arm_resource_write active where active.status in ('inflight','uncertain'))
      limit 1) bad`;
}

/** The barriers that hold a pending or inflight write of the Environment, read
 * once per sweep of the worker. */
export async function heldMemberBarriers(
  db: Kysely<Database>,
  tenant: string,
  environmentId: string,
) {
  const { rows } = await sql<HeldMemberBarrier>`${heldBarriers(
    environmentId,
    sql`select coalesce(dep.version,w.version),dep.id from arm_resource_write w join environment e on e.id=w.environment_id
      cross join lateral jsonb_to_recordset(w.dependencies) dep(id text,version int,"peerEnvironment" uuid)
      where dep."peerEnvironment" is null and e.tenant_id=${tenant} and w.environment_id=${environmentId}
        and w.status in ('pending','inflight')`,
  )}`.execute(db);
  return rows;
}

// The writes before barrier b and when each of them succeeded: a write of
// this Environment when it was confirmed, one of another Environment when its
// target was.
const barrierBefores = sql`left join lateral jsonb_to_recordset(b.dependencies) dep(id text,version int,"confirmedAt" timestamptz,
    "peerEnvironment" uuid,"peerResource" text,"peerTarget" jsonb) on true
  left join lateral (select prior.version,prior.status,prior.confirmed_at,prior.succeeded_at from arm_resource_write prior where prior.id=dep.id and
    (case when dep."peerEnvironment" is null then prior.version=coalesce(dep.version,b.version)
      else prior.environment_id=dep."peerEnvironment" end)
    order by prior.version desc limit 1) p on true
  left join peer_write_confirmation proof on proof.environment_id=dep."peerEnvironment"
    and proof.resource=dep."peerResource" and proof.target_hash=sha256(convert_to(dep."peerTarget"::text,'UTF8'))
  cross join lateral (select coalesce(dep."confirmedAt",case when dep."peerEnvironment" is not null then proof.confirmed_at
    when p.status='confirmed' and p.confirmed_at is not null then coalesce(p.succeeded_at,p.confirmed_at) end) as at) success`;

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
      ${barrierBefores}
      where e.tenant_id=${tenant} and b.environment_id=${environmentId} and b.version=${version}
        and b.kind=${memberBarrier} and b.status='pending' and b.id=any(${ids}::text[])
      group by b.version,b.id) s
    where (b.version,b.id)=(s.version,s.id) and b.environment_id=${environmentId} and s.done
    returning b.id`;
}

/** The Settle time that the writes after an unconfirmed barrier would still
 * wait for the writes before it that succeeded, had the barrier been edges:
 * the writes after it that it holds, and the writes before it they wait for
 * (issue 221). A newer Version carries both on, as it does an active wait. */
export async function passedBarrierWaits(
  db: Kysely<Database>,
  tenant: string,
  environmentId: string,
  version: number,
  writeIds: readonly string[],
) {
  const {
    rows: [passed],
  } = await sql<{
    before: { id: string; version: number }[];
    after: { writeId: string; wait: ArmWriteWait["wait"]; seconds: number }[];
  }>`with barrier as materialized (
      select b.version,b.id,b.dependencies,job.settle_from from arm_resource_write b
      join arm_deployment job using(environment_id,version) join environment e on e.id=b.environment_id
      where e.tenant_id=${tenant} and b.environment_id=${environmentId} and b.version=${version}
        and b.kind=${memberBarrier} and b.status<>'confirmed'
    ), after as materialized (
      select b.id barrier,w.id,dep.wait,dep.seconds from arm_resource_write w
      cross join lateral jsonb_to_recordset(w.dependencies) dep(id text,version int,wait text,seconds int,"peerEnvironment" uuid)
      join barrier b on (b.version,b.id)=(coalesce(dep.version,w.version),dep.id)
      where w.environment_id=${environmentId} and w.version=${version} and w.id=any(${writeIds}::text[])
        and dep."peerEnvironment" is null and dep.seconds>0
    ), before as materialized (
      select b.id barrier,dep.id,coalesce(p.version,dep.version,b.version) as version,success.at,b.settle_from
      from barrier b ${barrierBefores} where success.at is not null
    ) select
      coalesce((select jsonb_agg(distinct jsonb_build_object('id',x.id,'version',x.version)) from before x
        where exists(select from after a where a.barrier=x.barrier
          and greatest(x.at,x.settle_from)+a.seconds*interval '1 second'>statement_timestamp())),'[]'::jsonb) as before,
      coalesce((select jsonb_agg(jsonb_build_object('writeId',a.id,'wait',a.wait,'seconds',a.seconds)) from after a
        where exists(select from before x where x.barrier=a.barrier
          and greatest(x.at,x.settle_from)+a.seconds*interval '1 second'>statement_timestamp())),'[]'::jsonb) as after`.execute(
    db,
  );
  return passed ?? { before: [], after: [] };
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
