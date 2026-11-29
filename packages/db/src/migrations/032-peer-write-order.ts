import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`lock table arm_environment_lease in exclusive mode`.execute(db);
  await sql`create function require_peer_worker() returns trigger language plpgsql as $$
    begin
      if current_setting('nsgfw.peer_worker',true)='1' then return new; end if;
      return null;
    end $$`.execute(db);
  await sql`create trigger require_peer_worker before insert on arm_environment_lease
    for each row execute function require_peer_worker()`.execute(db);
  await sql`update arm_environment_lease set expires_at=clock_timestamp()
    where owner is not null and expires_at>clock_timestamp()`.execute(db);
  await sql`alter table arm_deployment drop constraint arm_deployment_status_check,
    add check(status in ('queued','running','waiting','failed','deployed','superseded')),
    add column plan_version integer references version_commit(number),add column replan_hold jsonb`.execute(
    db,
  );
  await sql`create index arm_peer_write_history on arm_resource_write(environment_id,id,version desc)`.execute(
    db,
  );
  // A dispatcher records this timestamp atomically with the policy it observed.
  // Historical ARM checkpoints already have a readback timestamp.
  await sql`alter table deployed_state add column confirmed_at timestamptz`.execute(
    db,
  );
  await sql`update deployed_state s set confirmed_at=(
    select case when w.engine_value=s.value then w.confirmed_at end from arm_resource_write w where w.environment_id=s.environment_id
    and lower(w.resource_id)=lower(s.resource_id) and w.status='confirmed'
    order by w.confirmed_at desc limit 1)`.execute(db);
  await sql`create function invalidate_peer_confirmation() returns trigger language plpgsql as $$
    begin new.confirmed_at := null; return new; end $$`.execute(db);
  await sql`create trigger invalidate_peer_confirmation before update of value on deployed_state
    for each row when (new.value is distinct from old.value and new.confirmed_at is not distinct from old.confirmed_at)
    execute function invalidate_peer_confirmation()`.execute(db);
  // The Deployment reader needs evidence of an exact match without access
  // to the policy or the provider's full readback document.
  await sql`create view peer_write_confirmation as select s.environment_id,lower(s.resource_id) resource,
    sha256(convert_to(s.value::text,'UTF8')) target_hash,s.confirmed_at from deployed_state s
    join environment_member m on m.environment_id=s.environment_id and m.resource='/subscriptions/'||lower(split_part(s.resource_id,'/',3))
    where s.confirmed_at is not null
      and not exists(select from arm_resource_write active where active.environment_id=s.environment_id
        and lower(active.resource_id)=lower(s.resource_id) and active.status in ('inflight','uncertain'))
      and not exists(select from recovery_handover h where h.environment_id=s.environment_id and h.confirmed_at is null) and not exists(select from resource_drift d where
      d.environment_id=s.environment_id and d.kind=s.kind and d.resource_id=lower(s.resource_id))`.execute(
    db,
  );
  await sql`do $$ declare reader record; begin
    for reader in select distinct case when a.grantee=0 then 'public' else quote_ident(pg_get_userbyid(a.grantee)) end principal
      from pg_class c join pg_attribute col on col.attrelid=c.oid and col.attname='dependencies'
      cross join lateral (select * from aclexplode(c.relacl) union all select * from aclexplode(col.attacl)) a
      where c.oid='arm_resource_write'::regclass and a.privilege_type='SELECT' and a.grantee<>c.relowner
    loop execute format('grant select on peer_write_confirmation to %s',reader.principal); end loop;
    for reader in select distinct case when a.grantee=0 then 'public' else quote_ident(pg_get_userbyid(a.grantee)) end principal
      from pg_class c,lateral aclexplode(c.relacl) a where c.oid='resource_drift'::regclass
      and a.privilege_type='DELETE' and a.grantee<>c.relowner
    loop execute format('grant update(confirmed_at) on deployed_state to %s',reader.principal); end loop;
  end $$`.execute(db);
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
        where e.deployment_mode='ARM' and case
          when last_job.status in ('queued','running','waiting','failed') then
            exists(select from changed c where c.id in (r.nsg,r.subnet))
            or not exists(select from environment sibling where sibling.tenant_id=e.tenant_id and sibling.id<>e.id)
          when exists(select from change_set_preview p where (p.set_id,p.revision)=(new.set_id,new.revision)) then
            exists(select from reviewed p where p.id in (r.nsg,r.subnet))
          else exists(select from changed c where c.id in (r.nsg,r.subnet))
        end;
      return null;
    end $$`.execute(db);
}
