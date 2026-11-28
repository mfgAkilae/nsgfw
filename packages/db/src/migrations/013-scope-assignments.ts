import { sql, type Kysely } from "kysely";
export async function up(db: Kysely<unknown>) {
  await sql`alter table auth_session
    add column group_ids text[],
    add column group_checked_at timestamptz`.execute(db);
  await sql`create table scope_assignment (
    tenant_id text not null, scope text not null,
    kind text not null check (kind in ('user','group')), principal_id uuid not null,
    role text not null check(role in ('viewer','editor','approver','admin')),
    assigned_by text not null, assigned_at timestamptz not null default clock_timestamp(),
    primary key(tenant_id,scope,kind,principal_id)
  )`.execute(db);
  await sql`create index scope_assignment_principal on scope_assignment(tenant_id,kind,(principal_id::text))`.execute(
    db,
  );
  await createAccessScope(db);
}

export function createAccessScope(
  db: Kysely<unknown>,
  additionalVnets = sql``,
) {
  // Scope parents come only from the tenant's current catalog and committed Zone identities.
  return sql`create or replace view access_scope as
    with subs as (
      select e.tenant_id,e.id as env_id,m.resource from environment e
      join environment_member m on e.id=m.environment_id
      where m.resource ~ '^/subscriptions/[^/]+$'
    ), zones as (
      select e.tenant_id,e.id as env_id,v.id, v.value->>'name' as name, lower(v.value->>'vnetId') as vnet
      from rule_base_value v join environment e on e.id::text=v.value->>'environmentId'
      where v.kind='zone' and v.end_version is null
    ), vn as (
      select o.environment_id as env_id,lower(v->>'id') as id,v->>'name' as name
      from network_observation o cross join lateral jsonb_array_elements(o.snapshot->'vnets') v
      union all select env_id,vnet,regexp_replace(vnet,'^.*/','') from zones
      ${additionalVnets}
    ), vnets as (
      select distinct on (s.tenant_id,v.id) s.tenant_id,s.env_id,v.id,v.name,s.resource
      from vn v join subs s on v.env_id=s.env_id and split_part(v.id,'/',3)=split_part(s.resource,'/',3)
      and v.id like '/subscriptions/%' order by s.tenant_id,v.id,v.name
    )
    select tenant_id,'environment:'||id as key,'environment' as kind,name,'instance' as parent from environment
    union all select tenant_id,'subscription:'||split_part(resource,'/',3),'subscription',split_part(resource,'/',3),'environment:'||env_id from subs
    union all select tenant_id,'vnet:'||id,'vnet',name,'subscription:'||split_part(resource,'/',3) from vnets
    union all select z.tenant_id,'zone:'||z.id,'zone',z.name,'vnet:'||v.id from zones z
      join vnets v on v.env_id=z.env_id and v.id=z.vnet`.execute(db);
}
