import { sql, type Kysely } from "kysely";
import { hasRole, type AccessGrant } from "@nsgfw/model/access";
import type {
  DeploymentBadge,
  DeploymentDetail,
  DeploymentEnvironment,
  DeploymentSummary,
} from "@nsgfw/model/deployments";
import type { Database } from "./index.js";

type Db = Kysely<Database>;
type Key = { environmentId: string; version: number };

// Anchor each narrow grant in its current Environment, then match the Scopes
// recorded with each historical write. A grant alone never opens a sibling.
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
    select w.environment_id,w.version,w.id,w.position,w.resource_id,w.kind,w.status,
      w.error,w.attempts,w.confirmed_at,w.dependencies
    from arm_resource_write w join envs e on e.id=w.environment_id
    where e.whole or w.scopes ?| e.scopes or exists (
      select from jsonb_array_elements_text(w.scopes) s(key) where s.key like 'vnet:%'
        and (lower(s.key)=any(e.scopes) or ('subscription:'||lower(split_part(s.key,'/',3)))=any(e.scopes))
    ) or ('subscription:'||lower(split_part(w.resource_id,'/',3)))=any(e.scopes)
  ), jobs as not materialized (
    select d.environment_id,d.version,d.status,case when e.whole then d.error end as error,
      e.name,c.actor_name,c.description,c.committed_at
    from arm_deployment d join envs e on e.id=d.environment_id
    join version_commit c on c.number=d.version join change_set s on s.id=c.set_id and s.tenant_id=${tenant}
    where e.whole or exists(select from visible_writes w where (w.environment_id,w.version)=(d.environment_id,d.version))
      or (not exists(select from arm_resource_write w where (w.environment_id,w.version)=(d.environment_id,d.version))
        and exists(
          select from change_set_preview p
          cross join lateral jsonb_array_elements_text(p.result #> '{preview,affectedZoneIds}') affected(id)
          join rule_base_value z on z.kind='zone' and z.id=affected.id
          where (p.set_id,p.revision)=(c.set_id,c.revision)
            and z.first_version<=d.version and (z.end_version is null or z.end_version>=d.version)
            and z.value->>'environmentId'=d.environment_id::text
            and e.scopes && array['zone:'||z.id,'vnet:'||lower(z.value->>'vnetId'),
              'subscription:'||lower(split_part(z.value->>'vnetId','/',3))]
        ))
  )`;
}

const summaryColumns = sql`j.environment_id as "environmentId",j.name as "environmentName",
  j.version,j.status,j.error,j.actor_name as actor,j.description,j.committed_at as "committedAt",
  counts.total as "totalWrites", counts.confirmed as "confirmedWrites"`;
const writeCounts = sql`cross join lateral (
  select count(*)::int as total, (count(*) filter(where w.status='confirmed'))::int as confirmed
  from visible_writes w where (w.environment_id,w.version)=(j.environment_id,j.version)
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
    select ${summaryColumns} from jobs j ${writeCounts} order by j.version desc,j.name,j.environment_id`.execute(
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

export async function deploymentDetail(
  db: Db,
  tenant: string,
  grants: AccessGrant[],
  key: Key,
) {
  const visible = visibility(tenant, grants);
  const { rows } = await sql<DeploymentDetail>`with ${visible}
    select ${summaryColumns}, coalesce((
      select jsonb_agg(to_jsonb(item) order by item.position,item.id) from (
        select w.id,(row_number() over(order by w.position,w.id)-1)::int as position,w.resource_id as "resourceId",w.kind,w.status,w.error,w.attempts,w.confirmed_at as "confirmedAt",
          coalesce((select jsonb_agg(jsonb_build_object(
            'id',prior.id,'environmentId',prior.environment_id,'resourceId',prior.resource_id,
            'status',prior.status,'seconds',dep.seconds) order by dep.id)
            from jsonb_to_recordset(w.dependencies) dep(id text,seconds integer)
            left join visible_writes prior on (prior.version,prior.id)=(w.version,dep.id)
          ),'[]'::jsonb) as dependencies
        from visible_writes w where (w.environment_id,w.version)=(j.environment_id,j.version)
      ) item
    ),'[]'::jsonb) as writes
    from jobs j ${writeCounts} where j.environment_id=${key.environmentId} and j.version=${key.version}`.execute(
    db,
  );
  return rows[0];
}
