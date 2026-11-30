import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`alter table environment
    drop constraint environment_deployment_mode_check,
    add column terraform_settings jsonb,
    add column repository_allows_auto_merge boolean,
    add column terraform_bootstrap_pr jsonb,
    add column terraform_bootstrapped boolean not null default false,
    add constraint environment_deployment_mode_check check (
      (deployment_mode = 'ARM' and terraform_settings is null)
      or (deployment_mode = 'Terraform' and jsonb_typeof(terraform_settings) is not distinct from 'object')
    )`.execute(db);
  // Old ARM workers acquire through INSERT even when the lease already exists.
  // Fence them at PostgreSQL before they can dispatch a Terraform intent.
  await sql`create function fence_terraform_dispatch() returns trigger language plpgsql as $$
    begin
      if current_setting('nsgfw.terraform_worker', true) is distinct from '040'
        and exists(select from environment where id=new.environment_id and deployment_mode='Terraform') then
        return null;
      end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger fence_terraform_dispatch before insert on arm_environment_lease
    for each row execute function fence_terraform_dispatch()`.execute(db);
  // Older APIs can approve ARM marker handover independently of the worker.
  await sql`create function fence_terraform_handover() returns trigger language plpgsql as $$
    begin
      if new.approved_actor is not null and exists(select from environment
        where id=new.environment_id and deployment_mode='Terraform') then
        return null;
      end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger fence_terraform_handover before insert or update of approved_actor on recovery_handover
    for each row execute function fence_terraform_handover()`.execute(db);
  await sql`create unique index terraform_repository_base on environment(
    lower(terraform_settings->>'owner'), lower(terraform_settings->>'name'),
    (terraform_settings->>'baseBranch')
  ) where deployment_mode='Terraform'`.execute(db);
  await sql`create or replace function dispatch_arm_version() returns trigger language plpgsql as $$
    begin
      if tg_when='BEFORE' then
        perform pg_advisory_xact_lock(1314080582,69);
        return new;
      end if;
      insert into arm_deployment(environment_id,version)
      with changed as (
        select lower(coalesce(value->>'nsg',value->>'managedNsgId')) id from version_fact where
          kind in ('nsg','nsgRule') and (first_version=new.number or end_version=new.number)
        union select lower(value->>'subnetId') from rule_base_value where
          kind='zone' and (first_version=new.number or end_version=new.number)
      ), reviewed as (
        select lower(w->>'resourceId') id from change_set_preview p,
          lateral jsonb_array_elements(p.result#>'{plan,writes}') w where (p.set_id,p.revision)=(new.set_id,new.revision)
        union select lower(n->>'managedNsgId') from change_set_preview p,
          lateral jsonb_array_elements(p.result#>'{preview,nsgs}') n where (p.set_id,p.revision)=(new.set_id,new.revision)
      ), resources as (
        select e.id env,lower(z.value->>'managedNsgId') nsg,lower(z.value->>'subnetId') subnet
          from rule_base_value z join environment e on e.id::text=z.value->>'environmentId'
          where z.kind='zone' and z.first_version<=new.number and (z.end_version is null or z.end_version>=new.number)
        union all select environment_id,lower(resource_id),null from deployed_state
      )
      select distinct e.id,new.number from resources r join environment e on e.id=r.env
        join change_set s on s.id=new.set_id and s.tenant_id=e.tenant_id
        left join lateral (select status from arm_deployment j where j.environment_id=e.id order by version desc limit 1) last_job on true
        where case
          when last_job.status in ('queued','running','waiting','failed') then
            exists(select from changed c where c.id in (r.nsg,r.subnet))
            or not exists(select from environment sibling where sibling.tenant_id=e.tenant_id and sibling.id<>e.id)
          when exists(select from change_set_preview p where (p.set_id,p.revision)=(new.set_id,new.revision)) then
            exists(select from reviewed p where p.id in (r.nsg,r.subnet))
          else exists(select from changed c where c.id in (r.nsg,r.subnet))
        end;
      return null;
    end $$`.execute(db);
  await sql`alter table arm_resource_write add column terraform_step integer`.execute(
    db,
  );
  await sql`create table terraform_stage (
    environment_id uuid not null,
    version integer not null,
    position integer not null,
    write_ids text[] not null,
    files jsonb not null,
    pull jsonb,
    status text not null default 'publishing'
      check(status in ('publishing','open','merged','closed','observed','applyTimeout')),
    merged_at timestamptz,
    primary key(environment_id,version,position),
    foreign key(environment_id,version) references arm_deployment
  )`.execute(db);
  await sql`create unique index terraform_one_active_stage on terraform_stage(environment_id)
    where status in ('publishing','open','merged')`.execute(db);
  await sql`do $$ declare principal record; begin
    for principal in select distinct case when a.grantee=0 then 'public'
      else quote_ident(pg_get_userbyid(a.grantee)) end as name
      from pg_class c, lateral aclexplode(c.relacl) a where c.oid='arm_deployment'::regclass
      and a.grantee<>c.relowner and a.privilege_type='SELECT'
    loop
      execute format('grant select(environment_id,version,position,pull,status) on terraform_stage to %s',principal.name);
    end loop;

    for principal in select distinct case when a.grantee=0 then 'public'
      else quote_ident(pg_get_userbyid(a.grantee)) end as name
      from pg_class c, lateral aclexplode(c.relacl) a where c.oid='arm_environment_lease'::regclass
      and a.grantee<>c.relowner and a.privilege_type='INSERT'
    loop
      execute format('grant select,insert,update on terraform_stage to %s',principal.name);
    end loop;
  end $$`.execute(db);
}
