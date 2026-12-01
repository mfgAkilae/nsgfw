import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  // From 053 a write plan states a member-step boundary between groups of
  // network interfaces as a barrier (issue 221, ADR 0024). An older Preview
  // worker states it as one edge per pair, which at a few thousand network
  // interfaces no longer fits in a Preview.
  await sql`alter table change_set_preview add column read_member_barriers boolean not null default false`.execute(
    db,
  );
  await sql`do $$ declare entry record; begin
    for entry in select distinct a.grantee,a.privilege_type from pg_attribute c,lateral aclexplode(c.attacl) a
      where c.attrelid='change_set_preview'::regclass and c.attname='read_member_writes'
    loop execute format('grant %s(read_member_barriers) on change_set_preview to %s',entry.privilege_type,
      case when entry.grantee=0 then 'public' else quote_ident(pg_get_userbyid(entry.grantee)) end); end loop;
  end $$`.execute(db);
  // Raising rolls back the older worker's queue DELETE, so a capable peer
  // computes the Preview of every Change set that can plan member steps.
  await sql`create function require_member_barrier_preview() returns trigger language plpgsql security definer set row_security=off as $$
    begin
      if exists(select from change_set s where s.id=new.set_id
        and exists(select from environment e where e.tenant_id=s.tenant_id and e.deployment_mode='ARM') and (
        exists(select from rule_base_value v where v.kind='managedAddress'
          and v.first_version<=s.base_version and (v.end_version is null or v.end_version>s.base_version))
        or exists(select from (select distinct on (object_id) value from object_operation
          where set_id=s.id and kind='addresses' and revision<=new.revision order by object_id,revision desc) latest
          where latest.value->>'kind'='managedAsg')
        or exists(select from deployed_member d join environment e on e.id=d.environment_id where e.tenant_id=s.tenant_id)
      )) then raise exception 'Member-step barriers require a capable Preview worker'; end if;
      return new;
    end $$`.execute(db);
  await sql`do $$ begin execute format('alter function require_member_barrier_preview() set search_path to pg_catalog, %I, pg_temp',current_schema()); end $$`.execute(
    db,
  );
  await sql`revoke all on function require_member_barrier_preview() from public`.execute(
    db,
  );
  await sql`create trigger require_member_barrier_preview before insert on change_set_preview for each row
    when (new.read_member_writes and not new.read_member_barriers) execute function require_member_barrier_preview()`.execute(
    db,
  );
  // An older replica would read such a plan without its barriers. It sees
  // no Preview and waits for a capable peer.
  await sql`create policy member_barrier_payload on change_set_preview as restrictive for select
    using (current_setting('nsgfw.member_barrier_reader',true) = '053'
      or not coalesce(result @? '$.plan.barriers[*]',false))`.execute(db);
  // 039c's default keeps GRANT-only access while no other policy exists.
  await sql`do $$ begin
    if exists(select from pg_catalog.pg_policy where polrelid='change_set_preview'::regclass
      and polname='nsgfw_managed_payload_default') then
      alter policy nsgfw_managed_payload_default on change_set_preview using(not exists(
        select from pg_catalog.pg_policy where polrelid='change_set_preview'::regclass
        and polname not in ('nsgfw_managed_payload_default','managed_asg_payload','member_write_payload','member_barrier_payload')));
    end if;
  end $$`.execute(db);

  // A Deployment worker before 053 would send a barrier row to Azure as a
  // write. It may not claim an Environment while a Deployment there that is
  // not finished holds one, or a membership Overwrite an unfinished one.
  // Plans without barriers stay open to it.
  await sql`create function fence_member_barriers() returns trigger language plpgsql security definer as $$
    begin
      if new.owner is not null and current_setting('nsgfw.member_barriers',true) is distinct from '053'
        and exists(select from arm_resource_write w join arm_deployment d using(environment_id,version)
          where w.environment_id=new.environment_id and w.kind='memberBarrier'
          and (d.status in ('queued','running','waiting','failed') or (w.id like 'overwrite/%' and w.status='pending'))) then
        return null;
      end if;
      return new;
    end $$`.execute(db);
  await sql`do $$ begin execute format('alter function fence_member_barriers() set search_path to pg_catalog, %I, pg_temp',current_schema()); end $$`.execute(
    db,
  );
  await sql`revoke all on function fence_member_barriers() from public`.execute(
    db,
  );
  await sql`create trigger fence_member_barriers before insert or update of owner on arm_environment_lease
    for each row execute function fence_member_barriers()`.execute(db);
  await sql`create index arm_member_barriers on arm_resource_write(environment_id,version) where kind='memberBarrier'`.execute(
    db,
  );
  // 047 counts a write of an unknown VNet in every VNet. A barrier belongs to
  // no VNet, and the writes after it hold theirs until it is confirmed.
  await sql`create or replace function member_overwrite_lock(env uuid, vnet text, skip uuid) returns boolean language sql stable security definer as $$
    select exists(select from resource_drift x where x.environment_id=env and x.kind in ('nsg','subnet')
        and coalesce(member_resource_vnet(env,x.resource_id),vnet)=vnet)
      or exists(select from arm_resource_write w where w.environment_id=env and w.status in ('pending','inflight','uncertain')
        and w.kind<>'memberBarrier'
        and not (w.kind='createAsg' and w.id like 'overwrite/%')
        and not (w.status='pending' and w.id not like 'overwrite/%' and exists(select from arm_deployment d
          where d.environment_id=w.environment_id and d.version=w.version and d.status='failed'))
        and coalesce(lower(w.engine_value->>'vnetId'),member_resource_vnet(env,w.resource_id),vnet)=vnet)
      or exists(select from drift_overwrite q join resource_drift x on x.environment_id=q.environment_id and x.resource_id=q.resource_id
        where q.environment_id=env and not q.consumed and q.id is distinct from skip and x.kind='nic' and lower(x.member->>'vnetId')=vnet)
    $$`.execute(db);
  await sql`do $$ begin execute format('alter function member_overwrite_lock(uuid,text,uuid) set search_path to pg_catalog, %I, pg_temp',current_schema()); end $$`.execute(
    db,
  );
}
