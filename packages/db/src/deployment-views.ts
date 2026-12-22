import {
  barrierHolds,
  memberBarrier,
  peerNicWritten,
  writeWaitQuery,
} from "./arm-write-waits.js";
import { sql, type Kysely } from "kysely";
import { atLeast, hasRole, type AccessGrant } from "@nsgfw/model/access";
import type {
  DeploymentBadge,
  DeploymentDetail,
  DeploymentEnvironment,
  DeploymentSummary,
} from "@nsgfw/model/deployments";
import type { Zone } from "@nsgfw/model";
import { lockAccess, sessionGrants, type AccessActor } from "./access.js";
import { coverageFromGrants } from "./coverage-access.js";
import type { Database } from "./index.js";
import { visibleMemberStepFlows } from "./preview-projection.js";
import { terraformOverwriteSuperseded } from "./terraform-drift.js";

type Db = Kysely<Database>;
type Key = { environmentId: string; version: number };

export type DeploymentReader<T> = (
  trx: Db,
  grants: AccessGrant[],
) => Promise<T>;

export function scopedDeploymentRead<T>(
  db: Db,
  tenant: string,
  actor: AccessActor,
  read: DeploymentReader<T>,
) {
  return db.transaction().execute(async (trx) => {
    await lockAccess(trx);
    const grants = await sessionGrants(trx, tenant, actor);
    if (!hasRole(grants, "viewer")) return { status: 403 } as const;
    const body = await read(trx, grants);
    return body === undefined
      ? ({ status: 404 } as const)
      : ({ status: 200, body } as const);
  });
}

// Anchor each narrow grant in its current Environment, then match the Scopes
// recorded with each historical write. A grant alone never opens a sibling.
const resourceVisible = sql`e.whole or w.scopes ?| e.scopes or exists (
      select from jsonb_array_elements_text(w.scopes) s(key) where s.key like 'vnet:%'
        and (lower(s.key)=any(e.scopes) or ('subscription:'||lower(split_part(s.key,'/',3)))=any(e.scopes))
    ) or ('subscription:'||lower(split_part(w.resource_id,'/',3)))=any(e.scopes)`;

function visibility(tenant: string, grants: AccessGrant[]) {
  const scopes = grants.map((g) => g.scope);
  const envs = hasRole(grants, "viewer", ["instance"])
    ? sql`
    select id,name,deployment_mode,true as whole,'{}'::text[] as scopes from environment where tenant_id=${tenant}
  `
    : sql`
    with recursive ancestors as (
      select n.key as granted,n.key,n.parent from access_scope n where n.tenant_id=${tenant} and n.key=any(${scopes}::text[])
      union all select a.granted,p.key,p.parent from ancestors a join access_scope p on p.key=a.parent and p.tenant_id=${tenant}
    )
    select e.id,e.name,e.deployment_mode,bool_or(a.granted=a.key) as whole,array_agg(distinct a.granted) as scopes
    from environment e join ancestors a on a.key='environment:'||e.id
    where e.tenant_id=${tenant} group by e.id
  `;
  return sql`envs as (${envs}), visible_writes as not materialized (
    select w.environment_id,w.version,w.id,w.position,w.resource_id,w.kind,case when w.status='pending' and exists(select from inventory_zone_flag f where f.environment_id=w.environment_id and lower(w.resource_id) in (lower(f.value->>'subnetId'),lower(f.value->>'managedNsgId'))) then 'skipped' else w.status end status,
      w.error,w.last_error,w.attempts,w.confirmed_at,w.dependencies
    from arm_resource_write w join envs e on e.id=w.environment_id
    where ${resourceVisible}
  ), jobs as not materialized (
    select d.environment_id,d.version,d.plan_version,d.status,case
      when not e.whole then null
      -- A legacy cycle message can contain tenant-wide flows without peer Scope keys.
      when d.error like 'Not orderable.%' and not ${hasRole(grants, "viewer", ["instance"])} then 'Not orderable.'
      else d.error end as error,
      e.name,c.actor_name,c.description,c.committed_at
    from arm_deployment d join envs e on e.id=d.environment_id
    join version_commit c on c.number=d.version join change_set s on s.id=c.set_id and s.tenant_id=${tenant}
    where e.whole or exists(select from visible_writes w where (w.environment_id,w.version)=(d.environment_id,d.version))
      or (not exists(select from arm_resource_write w where (w.environment_id,w.version)=(d.environment_id,d.version))
        and exists(
          select from rule_base_value z
          where z.kind='zone' and z.first_version<=d.version and (z.end_version is null or z.end_version>=d.version)
            and z.value->>'environmentId'=d.environment_id::text
            and (exists (
              select from change_set_preview p where (p.set_id,p.revision)=(c.set_id,c.revision) and (
                (p.result #> '{preview,affectedZoneIds}') ? z.id or exists (
                  select from jsonb_array_elements(p.result #> '{plan,writes}') w
                  where lower(w->>'resourceId') in (lower(z.value->>'managedNsgId'), lower(z.value->>'subnetId'))
                ) or exists (
                  select from jsonb_array_elements(p.result #> '{preview,nsgs}') n where lower(n->>'managedNsgId')=lower(z.value->>'managedNsgId')
                ))
            ) or (not exists(select from change_set_preview p where (p.set_id,p.revision)=(c.set_id,c.revision)) and (
              z.first_version=d.version or z.end_version=d.version or exists (
                select from version_fact f where f.kind='nsgRule' and (f.first_version=d.version or f.end_version=d.version)
                  and lower(f.value->>'nsg')=lower(z.value->>'managedNsgId')
              )
            )))
            and e.scopes && array['zone:'||z.id,'vnet:'||lower(z.value->>'vnetId'),
              'subscription:'||lower(split_part(z.value->>'vnetId','/',3))]
        ))
  )`;
}

const summaryColumns = sql`j.environment_id as "environmentId",j.name as "environmentName",
  j.version,j.status,j.error,j.actor_name as actor,j.description,j.committed_at as "committedAt",
  counts.total as "totalWrites", counts.confirmed as "confirmedWrites"`;

export async function failedDeploymentsFor(
  db: Db,
  tenant: string,
  grants: AccessGrant[],
  actor: string,
) {
  const administrators = grants.filter((grant) => grant.role === "admin");
  return (
    await sql<{
      environmentId: string;
      version: number;
      environmentName: string;
    }>`
    with ${visibility(tenant, grants)}
    select j.environment_id as "environmentId",j.version,j.name as "environmentName"
    from jobs j join version_commit v on v.number=j.version join change_set s on s.id=v.set_id
    where j.status='failed' and (v.actor_id=${actor} or s.owner_id=${actor}
      or (j.environment_id,j.version) in (with ${visibility(tenant, administrators)} select environment_id,version from jobs))
    order by j.version desc,j.name,j.environment_id`.execute(db)
  ).rows;
}
// A member-step barrier is no resource write (issue 221).
const writeCounts = sql`cross join lateral (
  select count(*)::int as total, (count(*) filter(where w.status='confirmed'))::int as confirmed
  from visible_writes w where (w.environment_id,w.version)=(j.environment_id,j.version) and w.kind<>${memberBarrier}
) counts`;

export async function deploymentOverview(
  db: Db,
  tenant: string,
  grants: AccessGrant[],
) {
  const visible = visibility(tenant, grants);
  return (
    await sql<DeploymentEnvironment>`with ${visible}
    select e.id as "environmentId", e.name as "environmentName", e.deployment_mode as "deploymentMode", to_jsonb(latest) as latest
    from envs e left join lateral (
      select ${summaryColumns} from (
        select * from jobs where environment_id=e.id order by version desc limit 1
      ) j ${writeCounts}
    ) latest on true order by e.name,e.id`.execute(db)
  ).rows;
}

export async function deploymentHistory(
  db: Db,
  tenant: string,
  grants: AccessGrant[],
) {
  const visible = visibility(tenant, grants);
  return (
    await sql<DeploymentSummary>`with ${visible}
    select * from (
      select ${summaryColumns},null::text as "overwriteId" from jobs j ${writeCounts}
      union all
      select w.environment_id,e.name,w.version,
        coalesce(steps.status,case when w.consumed then 'superseded' else 'queued' end),
        steps.error,w.actor_name,w.resource_id,w.requested_at,greatest(steps.total,1),steps.confirmed,'overwrite/'||w.id
      from drift_overwrite w join envs e on e.id=w.environment_id
      -- A membership Overwrite has one row per member step before its last one.
      cross join lateral (
        select count(*)::int total,(count(*) filter(where step.status='confirmed'))::int confirmed,
          case when bool_or(step.status in ('failed','uncertain')) then 'failed' when bool_or(step.status='inflight') then 'running'
            when bool_or(step.status='pending') then case when bool_or(step.status='confirmed') then 'running' else 'queued' end
            when bool_and(step.status='confirmed') then 'deployed' end status,
          (array_agg(step.error order by step.error='Dependency failed.',step.position) filter(where step.error is not null))[1] error
        from visible_writes step where step.environment_id=w.environment_id and step.version=w.version and step.kind<>${memberBarrier}
          and (step.id='overwrite/'||w.id or step.id like 'overwrite/'||w.id||'/%')
      ) steps
      where ${resourceVisible}
      union all
      -- Repository metadata and rejections stay with Environment readers.
      select o.environment_id,e.name,o.version,
        case when not o.consumed then 'queued' when s.status='observed' then 'deployed'
          when s.status in ('publishing','open','merged') then 'running'
          when o.error=${terraformOverwriteSuperseded} then 'superseded' else 'failed' end,
        case when e.whole then o.error end,case when e.whole then o.actor_name else '' end,o.path,o.requested_at,
        1,case when s.status='observed' then 1 else 0 end,'terraform/'||o.id
      from terraform_overwrite o join envs e on e.id=o.environment_id left join terraform_stage s
        on (s.environment_id,s.version,s.position)=(o.environment_id,o.version,o.position)
      -- Like the Drift view: a Zone reader sees it only when every affected Zone is theirs.
      where e.whole or (o.scopes @? '$[*] ? (@ starts with "zone:")' and not exists(
        select from jsonb_array_elements_text(o.scopes) k(key) where k.key like 'zone:%'
          and not k.key=any(e.scopes) and not exists(select from rule_base_value z
            where z.kind='zone' and 'zone:'||z.id=k.key and z.value->>'environmentId'=o.environment_id::text
              and e.scopes && array['vnet:'||lower(z.value->>'vnetId'),'subscription:'||lower(split_part(z.value->>'vnetId','/',3))])))
    ) history order by "committedAt" desc,version desc,"environmentName","environmentId","overwriteId"`.execute(
      db,
    )
  ).rows;
}

export async function deploymentBadges(
  db: Db,
  tenant: string,
  grants: AccessGrant[],
) {
  const visible = visibility(tenant, grants);
  const { rows } = await sql<
    DeploymentBadge & { version: number }
  >`with ${visible}
    select environment_id as "environmentId",name as "environmentName",version,status
    from jobs order by version,name,environment_id`.execute(db);
  const badges = new Map<number, DeploymentBadge[]>();
  for (const { version, ...badge } of rows) {
    const bucket = badges.get(version) ?? [];
    bucket.push(badge);
    badges.set(version, bucket);
  }
  return badges;
}

interface RetryState {
  setId: string;
  ticket: string | null;
  queued: boolean;
  whole: boolean;
  eligible: boolean;
  failures: { id: string; scopes: string[]; editable: boolean }[];
}

function retryStateQuery(tenant: string, grants: AccessGrant[], key: Key) {
  const editable = visibility(
    tenant,
    grants.filter((g) => atLeast(g.role, "editor")),
  );
  return sql<RetryState>`with ${editable}, failures as (
    select w.id,w.scopes,exists(select from visible_writes v where (v.environment_id,v.version,v.id)=(w.environment_id,w.version,w.id)) editable
    from arm_resource_write w where w.environment_id=${key.environmentId} and w.version=${key.version}
        and (w.status='uncertain' or (w.status='failed' and w.error is distinct from 'Dependency failed.'
          and w.error is distinct from 'Managed ASG member steps required.'))
  )
  select c.set_id as "setId",c.ticket,r.version is not null as queued,exists(select from envs where id=d.environment_id and whole) as whole,
      (d.status='failed' or (d.status in ('running','waiting') and exists(select from failures)))
        and (d.error is distinct from 'Managed ASG member steps required.' or exists(select from failures)) and r.version is null and
       not exists(select from arm_deployment later where later.environment_id=d.environment_id and later.version>d.version) eligible,
    coalesce((select jsonb_agg(to_jsonb(f)) from failures f),'[]'::jsonb) failures
  from arm_deployment d join environment e on e.id=d.environment_id join version_commit c on c.number=d.version
  join change_set s on s.id=c.set_id and s.tenant_id=e.tenant_id
  left join arm_deployment_retry r on (r.environment_id,r.version)=(d.environment_id,d.version)
  where e.tenant_id=${tenant} and d.environment_id=${key.environmentId} and d.version=${key.version}`;
}

export async function deploymentRetryState(
  db: Db,
  tenant: string,
  grants: AccessGrant[],
  key: Key,
) {
  const { rows } = await retryStateQuery(tenant, grants, key).execute(db);
  return rows[0];
}

export function retrySelection(state: RetryState, writeId?: string) {
  const selected =
    writeId === undefined
      ? state.failures
      : state.failures.filter((w) => w.id === writeId);
  const authorized = selected.length
    ? selected.every((w) => w.editable)
    : state.whole;
  return {
    selected,
    authorized,
    eligible: state.eligible && (writeId === undefined || selected.length > 0),
  };
}

type MemberSteps = NonNullable<DeploymentDetail["memberSteps"]>;

/** The Zones of the Deployment's Version and later decide which network
 * interfaces, witness addresses and NSG tags a viewer sees (ADR 0023). */
async function visibleMemberSteps(
  db: Db,
  tenant: string,
  grants: AccessGrant[],
  memberSteps: MemberSteps,
  version: number,
): Promise<MemberSteps> {
  const access = coverageFromGrants(grants);
  if (access.instance) return memberSteps;
  const { rows } = await sql<{
    value: Zone;
  }>`select z.value from rule_base_value z join environment e on e.id::text=z.value->>'environmentId'
    where z.kind='zone' and e.tenant_id=${tenant} and (z.end_version is null or z.end_version>${version})`.execute(
    db,
  );
  const hidden: string[] = [],
    readable = new Set<string>(),
    denied = new Set<string>();
  for (const { value } of rows)
    if (access.canReadZone(value))
      readable.add(value.managedNsgId.toLowerCase());
    else {
      denied.add(value.managedNsgId.toLowerCase());
      hidden.push(...value.prefixes, ...value.settings.extraPrefixes);
    }
  return {
    ...memberSteps,
    flows: visibleMemberStepFlows(
      memberSteps.flows,
      access,
      hidden,
      (id) => readable.has(id.toLowerCase()) && !denied.has(id.toLowerCase()),
    ),
  };
}

export function deploymentDetailQuery(
  tenant: string,
  grants: AccessGrant[],
  key: Key,
) {
  const visible = visibility(tenant, grants);
  const waits = writeWaitQuery(
    tenant,
    key.environmentId,
    key.version,
    sql`array(select id from key_writes)`,
  );
  const barrierWaits = writeWaitQuery(
    tenant,
    sql`consumer.environment_id`,
    sql`consumer.version`,
    sql`array[consumer.id]`,
  );
  const consumerWaits = writeWaitQuery(
    tenant,
    sql`consumer.environment_id`,
    sql`consumer.version`,
    sql`consumer.ids`,
  );
  // Each column of a write is read once for all writes of the Deployment
  // into a map by write id (issue 247). A subquery per write multiplied the
  // planner's estimate of the writes, and at a few hundred writes the plan
  // crossed the JIT thresholds, which cost seconds per read. A join of two
  // derived sets is no better: without statistics the planner expects one
  // row on each side and scans one set for each row of the other. The
  // dependencies are looked up once per key, behind unnest(array(...)),
  // which the planner takes for 10 rows where it takes 100 per write for
  // jsonb_to_recordset. A map is read through a scalar subquery: as a joined
  // column, each sort above the join wrote the whole map with every row to
  // disk, gigabytes at 2,000 writes. A member-step barrier in another
  // Environment waits for many writes of this Deployment. Its waits are read
  // once, not once per write (issue 221). So are the confirmed barriers that
  // a write of it holds again (issue 235), and the waits of other writes
  // there, once per Deployment of theirs.
  return sql<
    Omit<DeploymentDetail, "retryQueued" | "canRetry"> & { retry: RetryState }
  >`with ${visible}, key_writes as materialized (
      select * from visible_writes where environment_id=${key.environmentId} and version=${key.version}
    ), active_waits as materialized (${waits}), boundary_waits as materialized (
      select consumer.resource_id,consumer.environment_id,consumer.version,consumer.id,consumer.kind,a."dependencyId",a."dependencyVersion"
      from visible_writes consumer cross join lateral (${barrierWaits}) a
      where consumer.kind=${memberBarrier} and consumer.status='pending' and consumer.environment_id<>${key.environmentId}
        and consumer.dependencies @> jsonb_build_array(jsonb_build_object('peerEnvironment',${key.environmentId}::uuid::text))
        and a."peerEnvironment"=${key.environmentId}::uuid
    ), consumer_waits as materialized (
      select distinct consumer.environment_id,consumer.version,a."writeId" as id,a."dependencyId",a."dependencyVersion" from (
        select environment_id,version,array_agg(id) ids from visible_writes
        where kind<>${memberBarrier} and status='pending' and environment_id<>${key.environmentId}
          and (dependencies @> jsonb_build_array(jsonb_build_object('peerEnvironment',${key.environmentId}::uuid::text))
            or dependencies @> jsonb_build_array(jsonb_build_object('version',${key.version}::integer)))
        group by environment_id,version
      ) consumer cross join lateral (${consumerWaits}) a
      where a."dependencyVersion"=${key.version} and (a."peerEnvironment"=${key.environmentId}::uuid or a."peerEnvironment" is null)
    ), held_boundaries as materialized (
      select b.resource_id,b.environment_id,b.version,b.id,b.kind,h."peerWrite",h.reason,
        (select max(p.version) from arm_resource_write p where p.environment_id=${key.environmentId} and p.id=h."peerWrite") as "peerVersion"
      from (${barrierHolds(tenant, key.environmentId)}) h join visible_writes b on (b.version,b.id)=(h.version,h.id)
    ), visible_zones as (
      select z.id,z.first_version,z.end_version,e.id environment_id,z.value from rule_base_value z join envs e on e.id::text=z.value->>'environmentId'
      where z.kind='zone' and (e.whole or e.scopes && array['zone:'||z.id,'vnet:'||lower(z.value->>'vnetId'),
          'subscription:'||lower(split_part(z.value->>'vnetId','/',3))])
    ), write_attempts as materialized (
      select jsonb_object_agg(subject,attempts) as map from (
        select a.subject,count(*)::int as attempts from audit_entry a join version_commit c on c.set_id=a."setId"
        where c.number=${key.version} and a."tenantId"=${tenant} and a.action='armResourceWrite' and a.result='sending'
          and ('environment:'||${key.environmentId}::uuid::text)=any(a.scopes) and a.subject is not null
        group by a.subject
      ) a
    ), dependency as materialized (
      select w.id as "writeId",w.version as "writeVersion",dep->>'id' as id,(dep->>'seconds')::integer as seconds,
        (dep->>'version')::integer as version,(dep->>'peerEnvironment')::uuid as "peerEnvironment"
      from key_writes w cross join lateral unnest(array(select jsonb_array_elements(w.dependencies))) dep
    ), peer_version as materialized (
      select jsonb_object_agg(k.key,v.version) as versions
      from unnest(array(select distinct "peerEnvironment"||' '||id from dependency where "peerEnvironment" is not null and id is not null)) k(key)
      cross join lateral (select max(p.version) as version from arm_resource_write p
        where p.environment_id=left(k.key,36)::uuid and p.id=substr(k.key,38)) v
    ), dependency_prior as materialized (
      select dep.*,case when dep."peerEnvironment" is null then coalesce(dep.version,dep."writeVersion")
        else ((select versions from peer_version)->>(dep."peerEnvironment"||' '||dep.id))::integer end as "priorVersion"
      from dependency dep
    ), prior_write as materialized (
      select jsonb_object_agg(k.key,jsonb_build_object('id',p.id,'environmentId',p.environment_id,
        'resourceId',p.resource_id,'status',p.status,'version',p.version)) as writes
      from unnest(array(select distinct "priorVersion"||' '||id from dependency_prior where "priorVersion" is not null and id is not null)) k(key)
      cross join lateral (select * from visible_writes v
        where v.version=split_part(k.key,' ',1)::integer and v.id=substr(k.key,strpos(k.key,' ')+1)) p
    ), write_dependencies as materialized (
      select jsonb_object_agg(id,dependencies) as map from (
        select dep."writeId" as id,jsonb_agg(jsonb_build_object(
          'id',prior.value->'id','environmentId',prior.value->'environmentId','resourceId',prior.value->'resourceId',
          'status',prior.value->'status','seconds',dep.seconds) ||
          case when (prior.value->>'version')::integer<>dep."writeVersion" then jsonb_build_object('version',(prior.value->>'version')::integer)
          else '{}'::jsonb end order by dep.id,dep.version) as dependencies
        from dependency_prior dep
        cross join lateral (select (select writes from prior_write)->(dep."priorVersion"||' '||dep.id) as value) prior
        group by dep."writeId"
      ) d
    ), write_waits as materialized (
      select jsonb_object_agg(id,waits) as map from (
        select a."writeId" as id,jsonb_agg(jsonb_build_object(
          'resourceId',coalesce(peer.resource_id,holder.resource_id,known.resource),'version',coalesce(peer.version,holder.version),
          'environmentId',coalesce(peer.environment_id,holder.environment_id,known.environment_id),'kind',a.wait,'seconds',a.seconds,
          'readyAt',a."readyAt",'error',peer.error,'crossings',coalesce((
            select jsonb_agg(jsonb_build_object('sourceZone',c->>'sourceZone','destinationZone',c->>'destinationZone',
              'source',c#>>'{witness,source}','destination',c#>>'{witness,destination}',
              'protocol',c#>>'{witness,protocol}','destinationPort',c#>'{witness,destinationPort}'))
            from jsonb_array_elements(a.crossings) c
            where (peer.id is not null or holder.version is not null or known.resource is not null) and exists(select from visible_zones z where z.id=c->>'sourceZone' and z.first_version<=coalesce(a."dependencyVersion",w.version) and (z.end_version is null or z.end_version>coalesce(a."dependencyVersion",w.version)))
              and exists(select from visible_zones z where z.id=c->>'destinationZone' and z.first_version<=coalesce(a."dependencyVersion",w.version) and (z.end_version is null or z.end_version>coalesce(a."dependencyVersion",w.version)))
          ),'[]'::jsonb)) ||
          -- The other Environment confirmed this network interface with
          -- another target than the one this pending write of a running or
          -- waiting Deployment waits for (issue 245).
          case when job.status in ('running','waiting') and w.status='pending'
            and not exists(select from inventory_zone_flag f where f.environment_id=w.environment_id and lower(w.resource_id) in (lower(f.value->>'subnetId'),lower(f.value->>'managedNsgId')))
            and a."readyAt" is null and a."dependencyId" ~ '^nic[12]:' and exists(select from peer_write_confirmation proof
            where proof.environment_id=a."peerEnvironment" and proof.resource=a."peerResource")
            and ${peerNicWritten(sql`a."peerEnvironment"`, sql`a."peerResource"`, sql`coalesce(job.plan_version,job.version)`)}
          then jsonb_build_object('reason','target') else '{}'::jsonb end order by a."dependencyVersion",a."dependencyId") as waits
        -- active_waits holds only writes of key_writes, so their row is read
        -- by its key. Joined to visible_writes, the planner rescanned all
        -- waits for each visible write of both Environments.
        from active_waits a join arm_resource_write w on (w.version,w.id)=(${key.version},a."writeId")
        join arm_deployment job on (job.environment_id,job.version)=(${key.environmentId},${key.version})
        left join visible_writes peer on a."peerWrite" is null and (peer.version,peer.id)=(a."dependencyVersion",a."dependencyId")
        -- A confirmed barrier held again names the write before it that
        -- holds it, as that write's edge would.
        left join lateral (select v.environment_id,v.version,v.resource_id from visible_writes v
          where (v.environment_id,v.id)=(a."peerEnvironment",a."peerWrite") order by v.version desc limit 1) holder on true
        left join lateral (select a."peerResource" as resource,e.id as environment_id from envs e
          where e.id=a."peerEnvironment" and (a."dependencyVersion" is null or (a."peerWrite" is not null and holder.version is null)) and (e.whole or exists(
            select from visible_zones z where z.environment_id=e.id and z.end_version is null
              and a."peerResource" in (lower(z.value->>'managedNsgId'),lower(z.value->>'subnetId'))))) known on true
        group by a."writeId"
      ) a
    ), write_waiting as materialized (
      select jsonb_object_agg(id,"waitingWrites") as map from (
        select c."dependencyId" as id,jsonb_agg(jsonb_build_object('resourceId',c.resource_id,'environmentId',c.environment_id,
          'version',c.version) || case when c.kind=${memberBarrier} then jsonb_build_object('kind',c.kind) else '{}'::jsonb end
          || case when c.reason is not null then jsonb_build_object('reason',c.reason) else '{}'::jsonb end
          order by c.version,c.id) as "waitingWrites"
        from (
          select consumer.resource_id,consumer.environment_id,consumer.version,consumer.id,consumer.kind,null as reason,a."dependencyId",a."dependencyVersion"
          from consumer_waits a join visible_writes consumer on (consumer.version,consumer.id)=(a.version,a.id)
          union all select b.resource_id,b.environment_id,b.version,b.id,b.kind,null,b."dependencyId",b."dependencyVersion" from boundary_waits b
          union all select b.resource_id,b.environment_id,b.version,b.id,b.kind,b.reason,b."peerWrite",b."peerVersion" from held_boundaries b
        ) c where c."dependencyId" is not null and c."dependencyVersion"=${key.version}
        group by c."dependencyId"
      ) c
    )
    select ${summaryColumns},j.plan_version as "planVersion", to_jsonb(retry) as retry,
    (select d.member_step_flows from arm_deployment d where (d.environment_id,d.version)=(j.environment_id,j.version)
      and d.status='failed' and d.error='Not orderable.') as "memberSteps",
    coalesce((select jsonb_agg(jsonb_build_object('position',s.position,'number',s.pull->'number',
      'url',s.pull->'url','status',s.status,'autoMerge',coalesce(e.repository_allows_auto_merge,false) and coalesce((e.terraform_settings->>'autoMerge')::boolean,false),
      'provider',coalesce(e.terraform_settings->>'provider','GitHub'),
      'rejectedByPolicy',s.status='open' and coalesce((s.pull->>'rejectedByPolicy')::boolean,false),
      'foreignMerge',s.status='closed' and s.pull->>'state' is not distinct from 'merged' and s.pull->'recoveryMerge' is null,
      'recoveryMerge',s.status='closed' and coalesce((s.pull->>'recoveryMerge')::boolean,false)) order by s.position)
      from terraform_stage s join environment e on e.id=s.environment_id
      join envs permitted on permitted.id=e.id and permitted.whole
      where s.environment_id=j.environment_id and s.version=j.version and s.pull is not null),'[]'::jsonb) as "terraformPullRequests",
    coalesce((
      select jsonb_agg(to_jsonb(item) order by item.position,item.id) from (
        select w.id,(row_number() over(order by w.position,w.id)-1)::int as position,w.resource_id as "resourceId",w.kind,w.status,w.error,w.last_error as "lastError",
          coalesce(((select map from write_attempts)->>concat('V',w.version,' · ',w.kind,' ',w.resource_id))::int,0) as attempts,
          w.confirmed_at as "confirmedAt",coalesce((select map from write_dependencies)->w.id,'[]'::jsonb) as dependencies,
          coalesce((select map from write_waits)->w.id,'[]'::jsonb) as waits,
          coalesce((select map from write_waiting)->w.id,'[]'::jsonb) as "waitingWrites"
        from key_writes w
        where (w.environment_id,w.version)=(j.environment_id,j.version)
      ) item
    ),'[]'::jsonb) as writes
    from jobs j cross join lateral (
      select count(*)::int as total,(count(*) filter(where w.status='confirmed'))::int as confirmed
      from key_writes w where (w.environment_id,w.version)=(j.environment_id,j.version) and w.kind<>${memberBarrier}
    ) counts cross join (${retryStateQuery(tenant, grants, key)}) retry where j.environment_id=${key.environmentId} and j.version=${key.version}`;
}

export async function deploymentDetail(
  db: Db,
  tenant: string,
  grants: AccessGrant[],
  key: Key,
) {
  const { rows } = await deploymentDetailQuery(tenant, grants, key).execute(db);
  const row = rows[0];
  if (!row) return;
  const { retry: state, memberSteps, ...view } = row;
  const selection = retrySelection(state);
  const allowed = new Set(
    state.failures.filter((w) => w.editable).map((w) => w.id),
  );
  return {
    ...view,
    memberSteps:
      memberSteps &&
      (await visibleMemberSteps(db, tenant, grants, memberSteps, key.version)),
    canRetry: selection.eligible && selection.authorized,
    retryQueued: state.queued,
    writes: view.writes.map((w) => ({
      ...w,
      canRetry: state.eligible && allowed.has(w.id),
    })),
  } satisfies DeploymentDetail;
}

export async function canReadDeployment(
  db: Db,
  tenant: string,
  grants: AccessGrant[],
  key: Key,
) {
  const { rows } =
    await sql`with ${visibility(tenant, grants)} select from jobs where environment_id=${key.environmentId} and version=${key.version}`.execute(
      db,
    );
  return rows.length > 0;
}
