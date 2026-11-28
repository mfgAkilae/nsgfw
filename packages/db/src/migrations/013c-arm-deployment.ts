import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`alter table environment add column flush_connection boolean not null default false`.execute(
    db,
  );
  await sql`alter table deployed_state add column arm_state jsonb`.execute(db);
  // A legacy onboarding writer could insert only the four original columns.
  // Keep that ability without granting authority to confirm an ARM readback.
  await sql`do $$ declare p record; principal text; begin
    for p in select a.grantee,a.is_grantable from pg_class c,lateral aclexplode(c.relacl) a
      where c.oid='deployed_state'::regclass and a.privilege_type='INSERT' and a.grantee<>c.relowner
    loop
      principal:=case when p.grantee=0 then 'public' else quote_ident(pg_get_userbyid(p.grantee)) end;
      execute format('revoke insert on deployed_state from %s',principal);
      execute format('grant insert(environment_id,kind,resource_id,value) on deployed_state to %s %s',
        principal,case when p.is_grantable then 'with grant option' else '' end);
    end loop;
  end $$`.execute(db);
  await sql`create table arm_deployment (
    environment_id uuid not null references environment, version integer not null references version_commit(number),
    verify_started_at timestamptz, verify_due_at timestamptz, error text, status text not null default 'queued' check(status in ('queued','running','failed','deployed','superseded')),
    primary key(environment_id,version)
  )`.execute(db);
  await sql`create table arm_write_budget (subscription text primary key, available_at timestamptz not null)`.execute(
    db,
  );
  await sql`create table arm_resource_write (
    environment_id uuid not null, version integer not null, id text not null, position integer not null,
    resource_id text not null, kind text not null, target jsonb, engine_value jsonb, previous_value jsonb, dependencies jsonb not null, scopes jsonb not null,
    status text not null default 'pending' check(status in ('pending','inflight','uncertain','confirmed','failed','superseded')),
    rechecked_for integer, retry_started_at timestamptz, operation text, accepted boolean not null default false, attempts integer not null default 0,
    due_at timestamptz not null default now(), confirmed_at timestamptz, error text,
    primary key(version,id), foreign key(environment_id,version) references arm_deployment
  )`.execute(db);
  await sql`create index arm_environment_writes on arm_resource_write(environment_id,version,status)`.execute(
    db,
  );
  await sql`create index arm_recent_confirmations on arm_resource_write(confirmed_at) where confirmed_at is not null`.execute(
    db,
  );
  await sql`create index arm_unfinished_deployments on arm_deployment(environment_id) where status in ('queued','running')`.execute(
    db,
  );
  // Existing publishers must still be able to commit between migration and worker rollout.
  await sql`do $$ declare principal record; begin
    for principal in select distinct case when a.grantee=0 then 'public' else quote_ident(pg_get_userbyid(a.grantee)) end as name
      from pg_class c,lateral aclexplode(c.relacl) a where c.oid='version_commit'::regclass and a.privilege_type='INSERT' and a.grantee<>c.relowner
    loop
      execute format('grant select,insert(environment_id,version) on arm_deployment to %s',principal.name);
    end loop;
  end $$`.execute(db);
  // The publishing transaction also dispatches Versions from older API replicas.
  await sql`create function dispatch_arm_version() returns trigger language plpgsql as $$
    begin
      if tg_when='BEFORE' then
        -- Publication and worker transactions both take this lock before the audit chain lock.
        perform pg_advisory_xact_lock(1314080582,69);
        return new;
      end if;
      insert into arm_deployment(environment_id,version)
      with review as (
        select p.result from change_set_preview p where (p.set_id,p.revision)=(new.set_id,new.revision)
      ), writes as (
        select lower(w->>'resourceId') id from review p
        cross join lateral jsonb_array_elements(p.result->'plan'->'writes') w
        union select lower(n->>'managedNsgId') from review p
        cross join lateral jsonb_array_elements(p.result->'preview'->'nsgs') n
        union select lower(f.value->>'nsg') from version_fact f where not exists(select from review)
          and f.kind='nsgRule' and (f.first_version=new.number or f.end_version=new.number)
        union select lower(z.value->>'subnetId') from rule_base_value z where not exists(select from review)
          and z.kind='zone' and (z.first_version=new.number or z.end_version=new.number)
      ), touched as (
        select e.id env from rule_base_value z join environment e on e.id::text=z.value->>'environmentId'
        where z.kind='zone' and z.first_version<=new.number and (z.end_version is null or z.end_version>=new.number)
        and (lower(z.value->>'managedNsgId') in (select id from writes)
          or lower(z.value->>'subnetId') in (select id from writes))
        union select environment_id from deployed_state where lower(resource_id) in (select id from writes)
        union select environment_id from (select distinct on(environment_id) environment_id,status
          from arm_deployment order by environment_id,version desc) latest where status in ('queued','running','failed')
      )
      select e.id,new.number from touched join environment e on e.id=touched.env
        join change_set s on s.id=new.set_id and s.tenant_id=e.tenant_id where e.deployment_mode='ARM';
      return null;
    end $$`.execute(db);
  await sql`create trigger lock_arm_publication before insert on version_commit
    for each row execute function dispatch_arm_version()`.execute(db);
  await sql`create constraint trigger dispatch_arm after insert on version_commit
    deferrable initially deferred for each row execute function dispatch_arm_version()`.execute(
    db,
  );
}
