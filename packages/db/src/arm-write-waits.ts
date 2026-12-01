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

// The asked writes w, each read by its primary key (version, id). Offset 0
// keeps the lookup and keeps w.environment_id outside the subquery: without
// statistics PostgreSQL otherwise prefers the narrower arm_environment_writes
// index and scans every write of the Deployment per asked id, turning
// quadratic (issue 250). Only public columns are selected so the scoped REST
// serving role can run it.
const askedWrites = (
  environmentId: string | RawBuilder<unknown>,
  version: number | RawBuilder<unknown>,
  writeIds: RawBuilder<unknown>,
) => sql`(select distinct id from unnest(${writeIds}) id) asked
  join lateral (select x.environment_id,x.version,x.id,x.position,x.status,x.error,x.attempts,x.dependencies,x.due_at,x.retry_started_at,x.legacy_settle
    from arm_resource_write x
    where (x.version,x.id)=(${version},asked.id) offset 0) w on w.environment_id=${environmentId}`;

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
    ? sql`select version,id,"peerEnvironment","peerResource","peerWrite","provenAt" from jsonb_to_recordset(${JSON.stringify(held)}::jsonb)
        h(version int,id text,"peerEnvironment" uuid,"peerResource" text,"peerWrite" text,"provenAt" timestamptz)`
    : heldBarriers(
        environmentId,
        sql`select coalesce(dep.version,w.version),dep.id from ${askedWrites(environmentId, version, writeIds)}
          cross join lateral jsonb_to_recordset(w.dependencies) dep(id text,version int,"peerEnvironment" uuid)
          where dep."peerEnvironment" is null and ${waiting(includeSuperseded)}`,
      );
  return sql<ArmWriteWait>`with held_barrier as materialized (${barriers})
    select w.id as "writeId",dep.id as "dependencyId",
    case when dep."peerEnvironment" is not null then p.version when dep.id is not null then coalesce(dep.version,w.version) end as "dependencyVersion",
    case when dep."legacyConfirmedAt" is not null then 'confirmed' else p.status end as "dependencyStatus",
    coalesce(dep."peerEnvironment",hold."peerEnvironment") as "peerEnvironment",coalesce(dep."peerResource",hold."peerResource") as "peerResource",
    hold."peerWrite",p.error as "dependencyError",coalesce(dep.wait,case when dep.seconds=0 then 'succeeded' else 'settle' end) as wait,
    dep.seconds,deadline.at as "readyAt",coalesce(dep.crossings,'[]'::jsonb) as crossings
    from ${askedWrites(environmentId, version, writeIds)} join arm_deployment job using(environment_id,version)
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
        from arm_resource_write prior where dep."peerEnvironment" is null and (prior.version,prior.id)=(coalesce(dep.version,w.version),dep.id)
      union all (select prior.version,prior.status,prior.error,prior.confirmed_at,prior.succeeded_at
        from arm_resource_write prior where prior.environment_id=dep."peerEnvironment" and prior.id=dep.id
        order by prior.version desc limit 1)) p on true
    left join held_barrier hold on dep."peerEnvironment" is null and p.status='confirmed' and (hold.version,hold.id)=(p.version,dep.id)
    left join peer_write_confirmation proof on proof.environment_id=dep."peerEnvironment"
      and proof.resource=dep."peerResource" and proof.target_hash=sha256(convert_to(dep."peerTarget"::text,'UTF8'))
    cross join lateral (select coalesce(dep."legacyConfirmedAt",case when dep."peerEnvironment" is not null then proof.confirmed_at when p.status='confirmed' and p.confirmed_at is not null
      and hold."peerEnvironment" is null then greatest(coalesce(p.succeeded_at,p.confirmed_at),hold."provenAt") end) as at) success
    cross join lateral (select case when success.at is not null then
      greatest(success.at,job.settle_from)+dep.seconds*interval '1 second' end as at) deadline
    where e.tenant_id=${tenant} and ${waiting(includeSuperseded)}
      and (deadline.at is null or (dep.seconds>0 and deadline.at>statement_timestamp()))
    order by w.position,dep.id,dep.version`;
}

/** The kind of a row that stands for a member-step barrier (issue 221). It
 * writes nothing to Azure. */
export const memberBarrier = "memberBarrier";

/** A confirmed member-step barrier that holds the writes after it again for a
 * write before it in another Environment (peerEnvironment, with that write
 * and its resource), or whose writes after it wait a Settle time from a
 * later confirmation of a resource before it (provenAt). */
export interface HeldMemberBarrier {
  version: number;
  id: string;
  peerEnvironment: string | null;
  peerResource: string | null;
  peerWrite: string | null;
  /** Text keeps the microseconds the worker hands back to the query. */
  provenAt: string | null;
}

// A barrier compares the target of each write before it in another
// Environment once, when it is confirmed. Like that write's edge, it then
// holds the writes after it while that resource has Drift or a write in
// flight there, or that Environment a Handover nobody confirmed (047), and
// starts their Settle time again when the Deployed row of that resource is
// confirmed again. It does not compare the target again: the other
// Environment writes the next member step of the same network interface,
// after which an edge waited for good and the barrier waits one Settle time.
// Nor does it check environment_member again: once the subscription leaves
// that Environment, the barrier releases where an edge held for good. Each
// barrier reads the writes before it once per query, not once per write
// after it, and only a barrier that a write still waiting refers to. It reads
// the other Environment through member_barrier_peer_state, as the Deployment
// reader may not read its Drift or Handover. Offset 0 keeps the filter on
// environment_id inside the view; unnest keeps the planner at a few
// Environments, where distinct over the CTE assumes 100 and the estimate
// crosses the JIT threshold. Of several writes before it that hold it, the
// barrier names the first it lists, so each read names the same one.
//
// An NSG or subnet write before it is compared again through
// peer_write_confirmation, as by its edge, the membership of its
// subscription included (issue 230). Unlike a network interface, such a
// resource gets another target only from a newer Version, and the
// Deployment of the writes after the barrier then plans again
// (prepareDeployment) and gives the barrier the new targets of the writes
// the new plan still orders before the writes after it, keeps a peer whose
// state still equals its target and drops the others, as it replaces the
// edges; a newer Deployment there replaces the barrier instead. Either way
// the hold ends once the other Environment confirms the newest target.
function heldBarriers(
  environmentId: string | RawBuilder<unknown>,
  referenced: RawBuilder<unknown>,
) {
  return sql`with referenced as materialized (select b.version,b.id,b.dependencies,coalesce(b.succeeded_at,b.confirmed_at) succeeded
      from arm_resource_write b
      where b.environment_id=${environmentId} and b.kind=${memberBarrier} and b.status='confirmed' and (b.version,b.id) in (${referenced})
    ), peer_before as materialized (
      select b.version,b.id,dep."peerEnvironment",dep."peerResource" from referenced b
      cross join lateral jsonb_to_recordset(b.dependencies) dep("peerEnvironment" uuid,"peerResource" text)
      where dep."peerEnvironment" is not null
    ), peer_state as materialized (
      select s.environment_id,s.resource,s.held,s.proven_at from unnest(array(select distinct "peerEnvironment" from peer_before)) peer(id)
      cross join lateral (select * from member_barrier_peer_state s where s.environment_id=peer.id offset 0) s
    ), proven as (
      select x.version,x.id,max(s.proven_at) at from peer_before x
      join peer_state s on (s.environment_id,s.resource)=(x."peerEnvironment",x."peerResource")
      group by x.version,x.id
    )
    select b.version,b.id,bad."peerEnvironment",bad."peerResource",bad.id as "peerWrite",proven.at as "provenAt" from referenced b
    left join proven using(version,id)
    left join lateral (select dep.id,dep."peerEnvironment",dep."peerResource"
      from rows from (jsonb_to_recordset(b.dependencies) as (id text,"peerEnvironment" uuid,"peerResource" text,"peerTarget" jsonb))
        with ordinality dep(id,"peerEnvironment","peerResource","peerTarget",ord)
      where dep."peerEnvironment" in (select s.environment_id from peer_state s where s.resource is null)
        or (dep."peerEnvironment",dep."peerResource") in (select s.environment_id,s.resource from peer_state s where s.held)
        or (dep."peerEnvironment" is not null and (dep.id like 'nsg:%' or dep.id like 'subnet:%') and not exists(
          select from peer_write_confirmation proof where proof.environment_id=dep."peerEnvironment"
            and proof.resource=dep."peerResource" and proof.target_hash=sha256(convert_to(dep."peerTarget"::text,'UTF8'))))
      order by dep.ord limit 1) bad on true
    where bad."peerEnvironment" is not null or proven.at>b.succeeded`;
}

/** The barriers that hold a pending or inflight write of the Environment or
 * start its Settle time again, read once per sweep of the worker. */
export async function heldMemberBarriers(
  db: Kysely<Database>,
  tenant: string,
  environmentId: string,
) {
  const { rows } =
    await sql<HeldMemberBarrier>`select version,id,"peerEnvironment","peerResource","peerWrite","provenAt"::text as "provenAt" from (${heldBarriers(
      environmentId,
      sql`select coalesce(dep.version,w.version),dep.id from arm_resource_write w join environment e on e.id=w.environment_id
      cross join lateral jsonb_to_recordset(w.dependencies) dep(id text,version int,"peerEnvironment" uuid)
      where dep."peerEnvironment" is null and e.tenant_id=${tenant} and w.environment_id=${environmentId}
        and w.status in ('pending','inflight')`,
    )}) held`.execute(db);
  return rows;
}

/** Why a write of this Environment holds a confirmed member-step barrier of
 * another Environment again. */
export type BarrierHoldReason = "handover" | "write" | "drift" | "target";

/** The confirmed member-step barriers of other Environments of the tenant
 * that a write of this Environment holds again while a write after them still
 * waits, one row per such write (peerWrite), with the reason. The conditions
 * are those of heldBarriers, read from this side: an open Handover of this
 * Environment, a write in flight or uncertain on the resource, Drift on it,
 * or an NSG or subnet that lacks the target the barrier waits for.
 * member_barrier_peer_state holds a resource only for Drift or such a write,
 * so a held resource without a write in flight has Drift: the Deployment
 * reader may not read resource_drift (053). */
export function barrierHolds(tenant: string, environmentId: string) {
  return sql<{
    environmentId: string;
    version: number;
    id: string;
    peerWrite: string;
    reason: BarrierHoldReason;
  }>`with barrier as materialized (
      select b.environment_id,b.version,b.id,b.dependencies from arm_resource_write b join environment e on e.id=b.environment_id
      where e.tenant_id=${tenant} and e.id<>${environmentId} and b.kind=${memberBarrier} and b.status='confirmed'
        and b.dependencies @> jsonb_build_array(jsonb_build_object('peerEnvironment',${environmentId}::text))
        and exists(select from arm_resource_write w cross join lateral jsonb_to_recordset(w.dependencies) dep(id text,version int,"peerEnvironment" uuid)
          where w.environment_id=b.environment_id and w.status in ('pending','inflight') and dep."peerEnvironment" is null
            and (coalesce(dep.version,w.version),dep.id)=(b.version,b.id))
    ), state as materialized (
      select s.resource,s.held from member_barrier_peer_state s where s.environment_id=${environmentId} offset 0
    )
    select b.environment_id as "environmentId",b.version,b.id,dep.id as "peerWrite",why.reason from barrier b
    cross join lateral jsonb_to_recordset(b.dependencies) dep(id text,"peerEnvironment" uuid,"peerResource" text,"peerTarget" jsonb)
    cross join lateral (select case
      when exists(select from state s where s.resource is null) then 'handover'
      when dep."peerResource" in (select lower(x.resource_id) from arm_resource_write x
        where x.environment_id=${environmentId} and x.status in ('inflight','uncertain')) then 'write'
      when dep."peerResource" in (select s.resource from state s where s.held) then 'drift'
      when (dep.id like 'nsg:%' or dep.id like 'subnet:%') and not exists(select from peer_write_confirmation proof
        where proof.environment_id=dep."peerEnvironment" and proof.resource=dep."peerResource"
          and proof.target_hash=sha256(convert_to(dep."peerTarget"::text,'UTF8'))) then 'target'
      end as reason) why
    where dep."peerEnvironment"=${environmentId} and why.reason is not null`;
}

// The writes before barrier b and when each of them succeeded: a write of
// this Environment when it was confirmed, one of another Environment when its
// target was. A write of this Environment is found by its key; one case for
// both kinds hid the version from the key and scanned it for each write.
const barrierBefores = sql`left join lateral jsonb_to_recordset(b.dependencies) dep(id text,version int,"confirmedAt" timestamptz,
    "peerEnvironment" uuid,"peerResource" text,"peerTarget" jsonb) on true
  left join lateral (select prior.version,prior.status,prior.confirmed_at,prior.succeeded_at from arm_resource_write prior
      where dep."peerEnvironment" is null and (prior.version,prior.id)=(coalesce(dep.version,b.version),dep.id)
    union all (select prior.version,prior.status,prior.confirmed_at,prior.succeeded_at from arm_resource_write prior
      where prior.id=dep.id and prior.environment_id=dep."peerEnvironment" order by prior.version desc limit 1)) p on true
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
 * (issue 221). A newer Version carries both on, as it does an active wait.
 * A confirmed barrier that holds the writes after it again passes nothing
 * on: the Settle time left of the writes before it in this Environment ends
 * with its Version, where their edges would have carried it.
 *
 * A confirmed barrier after NSG or subnet writes that an active wait names
 * (`confirmed`) passes on the writes before it alone. A newer Version does
 * not count such a barrier as a recent write, and without them it would
 * miss their Crossing flows once a worker restart moved the wait past the
 * window of recent writes (issue 230). */
export async function passedBarrierWaits(
  db: Kysely<Database>,
  tenant: string,
  environmentId: string,
  version: number,
  writeIds: readonly string[],
  confirmed: readonly string[] = [],
) {
  const {
    rows: [passed],
  } = await sql<{
    before: { id: string; version: number }[];
    after: { writeId: string; wait: ArmWriteWait["wait"]; seconds: number }[];
  }>`with barrier as materialized (
      select b.version,b.id,b.dependencies,job.settle_from,b.status<>'confirmed' as open from arm_resource_write b
      join arm_deployment job using(environment_id,version) join environment e on e.id=b.environment_id
      where e.tenant_id=${tenant} and b.environment_id=${environmentId} and b.version=${version}
        and b.kind=${memberBarrier} and (b.status<>'confirmed' or (b.id=any(${confirmed}::text[]) and exists(
          select from jsonb_array_elements(b.dependencies) d where d->>'id' like 'nsg:%' or d->>'id' like 'subnet:%')))
    ), after as materialized (
      select b.id barrier,w.id,dep.wait,dep.seconds from arm_resource_write w
      cross join lateral jsonb_to_recordset(w.dependencies) dep(id text,version int,wait text,seconds int,"peerEnvironment" uuid)
      join barrier b on (b.version,b.id)=(coalesce(dep.version,w.version),dep.id)
      where w.environment_id=${environmentId} and w.version=${version} and w.id=any(${writeIds}::text[])
        and dep."peerEnvironment" is null and dep.seconds>0
    ), before as materialized (
      select b.id barrier,dep.id,coalesce(p.version,dep.version,b.version) as version,greatest(success.at,b.settle_from) as at
      from barrier b ${barrierBefores} where success.at is not null
    ),
    -- A pair waits longer the later its write before and the longer its write
    -- after waits, so each side needs only the other side's maximum per
    -- barrier, not every pair.
    reach as (select barrier,max(seconds) seconds from after group by barrier),
    latest as (select barrier,max(at) at from before group by barrier)
    select
      coalesce((select jsonb_agg(distinct jsonb_build_object('id',x.id,'version',x.version)) from before x join reach a using(barrier)
        where x.at+a.seconds*interval '1 second'>statement_timestamp()),'[]'::jsonb) as before,
      coalesce((select jsonb_agg(jsonb_build_object('writeId',a.id,'wait',a.wait,'seconds',a.seconds)) from after a join latest x using(barrier)
        where x.at+a.seconds*interval '1 second'>statement_timestamp()
          and a.barrier in (select id from barrier where open)),'[]'::jsonb) as after`.execute(
    db,
  );
  return passed ?? { before: [], after: [] };
}

/** In the scheduler and worker this expression is correlated with Deployment d.
 * A local chain whose root is waiting for a peer also releases the lease.
 *
 * Every pending write must wait for a peer or for a pending write of the same
 * Version. While the local edges of a Version form no cycle, following such
 * waits always ends at a write that waits for a peer: the chain the old
 * recursive walk found, without walking it (issue 235). So only the pending
 * writes without a pending write before them (root) must wait for a peer,
 * and only their waits are read; without a root, a cycle, those of every
 * pending write. The check finds writes in jsonb maps, built once, rather
 * than by joins: the planner estimates local_work from the average
 * Deployment, and for one much larger than the others it chose nested
 * loops over the CTEs, which grew with the square of the writes (issue 250).
 *
 * The engine refuses a plan with a cycle ("Not orderable."). A Deployment
 * that plans again under a newer Commit keeps its local edges and barriers
 * and adds the barriers of the new plan (prepareDeployment); no engine
 * checks that union. It has no cycle either: every barrier, and every edge
 * between writes of different kinds, leads forward through a created ASG,
 * the first member step, the NSG and subnet writes, the last member step and
 * a deleted ASG. Only the edges among NSG and subnet writes stay within one
 * kind, and a new plan adds none of them. Should a cycle arise anyway, the
 * walk kept its Deployment running, while this check parks it as waiting
 * once another of its writes waits for a peer. */
export function onlyPeerWork(tenant: string) {
  const waits = writeWaitQuery(
    tenant,
    sql`d.environment_id`,
    sql`d.version`,
    sql`array(select id from root union all select id from local_work where status='pending' and not exists(select from root))`,
  );
  return sql`(with local_work as materialized (
    select id,status,dependencies from arm_resource_write local where (local.environment_id,local.version)=(d.environment_id,d.version)
      and local.status in ('pending','inflight','failed','uncertain') and local.id not like 'overwrite/%'
  ), pending as materialized (
    select coalesce(jsonb_object_agg(id,true),'{}') ids from local_work where status='pending'
  ), root as materialized (
    select w.id from local_work w where w.status='pending' and not exists(
      select from jsonb_to_recordset(w.dependencies) edge(id text,version int,"peerEnvironment" uuid)
      where edge."peerEnvironment" is null and coalesce(edge.version,d.version)=d.version and (select ids from pending) ? edge.id)
  ), peer_wait as materialized (
    select count(*)>0 as found,coalesce(jsonb_object_agg(a."writeId",true),'{}') ids from (${waits}) a
    where a."peerEnvironment" is not null and a."readyAt" is null
  ) select not exists(select from local_work w where w.status in ('inflight','failed','uncertain'))
    and (select found from peer_wait) and not exists(select from root r where not (select ids from peer_wait) ? r.id))`;
}

/** In the worker this expression is correlated with running Deployment d.
 * A write that failed or is uncertain ends the Deployment once nothing is in
 * flight and every pending write waits for it or for a peer, directly or
 * through pending writes before it. As in onlyPeerWork, each pending write
 * must wait for a peer or for a pending, failed or uncertain write of the
 * same Version, which decides this without walking the chain while the
 * local edges form no cycle (issue 235): only the pending writes without
 * such a write before them must wait for a peer. On a cycle the walk kept
 * the Deployment running; this check ends it as failed. */
export function failureEndsWork(tenant: string) {
  const waits = writeWaitQuery(
    tenant,
    sql`d.environment_id`,
    sql`d.version`,
    sql`array(select id from root)`,
  );
  return sql`(with local_work as materialized (
    select id,status,dependencies from arm_resource_write local where (local.environment_id,local.version)=(d.environment_id,d.version)
      and local.status in ('pending','inflight','failed','uncertain')
  ), blocking as materialized (
    select coalesce(jsonb_object_agg(id,true),'{}') ids from local_work where status in ('pending','failed','uncertain')
  ), root as materialized (
    select w.id from local_work w where w.status='pending' and not exists(
      select from jsonb_to_recordset(w.dependencies) edge(id text,version int,"peerEnvironment" uuid)
      where edge."peerEnvironment" is null and coalesce(edge.version,d.version)=d.version and (select ids from blocking) ? edge.id)
  ), peer_wait as materialized (
    select coalesce(jsonb_object_agg(a."writeId",true),'{}') ids from (${waits}) a where a."peerEnvironment" is not null and a."readyAt" is null
  ) select exists(select from local_work w where w.status in ('failed','uncertain'))
    and not exists(select from local_work w where w.status='inflight')
    and not exists(select from root r where not (select ids from peer_wait) ? r.id))`;
}

/** The other Environment (`peer`) wrote network interface `resource` in a
 * Deployment planned from Version `planVersion` or later and has no write of
 * it left open or failed there. Until a newer Version, its confirmed state
 * stays, so a wait for another target ends only when the waiting Deployment
 * plans again (issue 245). */
export function peerNicWritten(
  peer: RawBuilder<unknown>,
  resource: RawBuilder<unknown>,
  planVersion: RawBuilder<unknown>,
) {
  return sql`exists(select from (select p.version,bool_or(p.status='confirmed') and bool_and(p.status in ('confirmed','superseded')) done
      from arm_resource_write p where p.environment_id=${peer} and p.id in ('nic1:'||${resource},'nic2:'||${resource})
      group by p.version order by p.version desc limit 1) written
    join arm_deployment n on (n.environment_id,n.version)=(${peer},written.version)
    where written.done and coalesce(n.plan_version,n.version)>=${planVersion})`;
}

/** In the scheduler and worker this expression is correlated with Deployment
 * d. A write of d waits for a network interface of another Environment to
 * reach the target d recorded when it planned its member steps, but that
 * Environment planned them from another Deployed state and confirmed another
 * target (issue 245). The edges waited until a newer Commit; d plans again
 * now. Drift, a write in flight or an open Handover there keeps the wait:
 * peer_write_confirmation then lists no state for the interface.
 *
 * d plans again once for each confirmation: the replan moves settle_from past
 * it. The new plan can wait there for another target again, when the
 * Deployed row moved without a write, and would otherwise plan again on
 * every tick. settle_from moves only in prepareDeployment, under the
 * publication lock and after this check, and every confirmation sets
 * confirmed_at under that lock too, so a later move hides no confirmation
 * this check has not seen. */
export const peerTargetMoved = sql`exists(select from arm_resource_write w
  cross join lateral jsonb_to_recordset(w.dependencies) dep(id text,"peerEnvironment" uuid,"peerResource" text,"peerTarget" jsonb)
  join peer_write_confirmation proof on proof.environment_id=dep."peerEnvironment" and proof.resource=dep."peerResource"
  where (w.environment_id,w.version)=(d.environment_id,d.version) and w.status='pending' and dep.id ~ '^nic[12]:'
    and proof.target_hash<>sha256(convert_to(dep."peerTarget"::text,'UTF8'))
    and (d.settle_from is null or proof.confirmed_at>d.settle_from)
    and ${peerNicWritten(sql`dep."peerEnvironment"`, sql`dep."peerResource"`, sql`coalesce(d.plan_version,d.version)`)})`;

// An accepted PUT outlives its lease. A newer Commit may remove the pairing.
export const pendingPeerReplan = sql`exists(select from arm_resource_write old where
  (old.version,old.id)=((d.replan_hold->>'version')::int,d.replan_hold->>'id') and old.status in ('inflight','uncertain')
  and not exists(select from version_commit c join change_set s on s.id=c.set_id join environment owner on owner.tenant_id=s.tenant_id
    where owner.id=d.environment_id and c.number>(d.replan_hold->>'planVersion')::int))`;
