import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`lock table arm_environment_lease in exclusive mode`.execute(db);
  // Only a complete, membership-verified Drift read can establish absence.
  await sql`create table inventory_poll (
    environment_id uuid primary key references environment on delete cascade,
    revision integer not null, facts jsonb not null, available boolean not null default true,
    current_adopt uuid references change_set(id) on delete set null
  )`.execute(db);
  // An older inventory worker can still complete a read during rollout.
  // A capable reader restores availability when it reconciles the new snapshot.
  await sql`create function invalidate_inventory_poll() returns trigger language plpgsql as $$
    begin
      update inventory_poll set available=false where environment_id=new.environment_id and available;
      return null;
    end $$`.execute(db);
  await sql`create trigger invalidate_inventory_poll after update of attempted_at on network_observation
    for each row when (not new.complete or old.snapshot is distinct from new.snapshot)
    execute function invalidate_inventory_poll()`.execute(db);
  await sql`alter table arm_deployment add column inventory_skipped text[] not null default array[]::text[]`.execute(
    db,
  );
  await sql`create view inventory_zone_flag as
    select e.tenant_id,e.id environment_id,z.id zone,z.value,case when m.resource is null then 'subscriptionLeft' else 'subnetDeleted' end reason
    from rule_base_value z join environment e on e.id::text=z.value->>'environmentId'
    left join inventory_poll p on p.environment_id=e.id
    left join network_observation latest on latest.environment_id=e.id
    left join environment_member m on m.environment_id=e.id and m.resource='/subscriptions/'||lower(split_part(z.value->>'subnetId','/',3))
    where z.kind='zone' and z.end_version is null and lower(z.value->>'subnetId') like '/subscriptions/%/subnets/%'
      and ((m.resource is null and (e.inventory='verified' or p.environment_id is not null)) or
        ((p.facts->'members') ? lower(split_part(z.value->>'subnetId','/',3)) and not ((p.facts->'bindings') ? lower(z.value->>'subnetId'))
          and not exists(select from jsonb_array_elements(latest.snapshot->'subnets') subnet where lower(subnet->>'id')=lower(z.value->>'subnetId'))))`.execute(
    db,
  );
  // Check the released resource pair on the same Version boundary as ordinary retirement.
  await sql`create or replace function require_history_operations() returns trigger language plpgsql as $$
    begin
      if exists (
        select 1 from zone_operation o
        left join rule_base_value v on v.kind='zone' and v.id=o.zone_id and v.end_version is null
        where o.set_id=new.set_id and o.revision<=new.revision and (
          (o.verb in ('edit','reinstate') and v.value is distinct from o.value) or
          (o.verb='remove' and (v.id is not null or (case when o.pins->'resolution'->>'action' in ('remove','forget') then exists(select from version_fact f where f.kind='nsg' and f.id=o.value->>'managedNsgId' and f.end_version is null) else not exists (
            select 1 from version_fact f where f.kind='nsg' and f.id=o.value->>'managedNsgId'
              and f.end_version is null and f.value->'retiredSubnet'->>'id'=o.value->>'subnetId'
          ) end)))
        )
      ) then raise exception 'Version omitted a Zone history operation'; end if;
      if exists (
        select 1 from (select prefixes from internal_space_operation
          where set_id=new.set_id and revision<=new.revision order by revision desc limit 1) o
        where not exists (select 1 from version_fact f where f.kind='setting' and f.id='internalAddressSpace'
          and f.end_version is null and f.value=to_jsonb(o.prefixes))
      ) then raise exception 'Version omitted an Internal address space operation'; end if;
      return null;
    end $$`.execute(db);

  // Keep the API's deployed_state grants narrow. Only move or release the confirmed pair
  // for a flagged Zone in a reviewed publication, while its source is still the active Version.
  await sql`create function resolve_inventory_flag() returns trigger language plpgsql security definer as $$
    declare op record; dest uuid;
    begin
      for op in select o.pins->'resolution' r,o.value candidate,f.value,f.environment_id,f.reason from zone_operation o
        join change_set s on s.id=o.set_id join inventory_zone_flag f on f.zone=o.zone_id and f.tenant_id=s.tenant_id
        where o.set_id=new.set_id and o.pins ? 'resolution' and o.revision<=new.revision
      loop
        if op.r->>'source'<>op.environment_id::text or exists(select from arm_resource_write w
          where w.status in ('inflight','uncertain') and lower(w.resource_id) in(lower(op.value->>'subnetId'),lower(op.value->>'managedNsgId'))) then
          raise exception 'Inventory flag resolution must wait for stable ownership';
        end if;
        if op.r->>'action'='rehome' and op.reason='subscriptionLeft' then
          select e.id into strict dest from environment e join environment_member m on m.environment_id=e.id
            join environment source on source.id=op.environment_id and source.tenant_id=e.tenant_id and source.deployment_mode=e.deployment_mode
            where e.id=(op.r->>'destination')::uuid and e.id::text=op.candidate->>'environmentId' and e.inventory='verified'
              and m.resource='/subscriptions/'||lower(split_part(op.value->>'subnetId','/',3));
          update deployed_state set environment_id=dest where environment_id=op.environment_id and
            lower(resource_id) in(lower(op.value->>'subnetId'),lower(op.value->>'managedNsgId'));

        elsif (op.r->>'action'='forget' and op.reason='subscriptionLeft') or (op.r->>'action'='remove' and op.reason='subnetDeleted') then
          delete from deployed_state where environment_id=op.environment_id and
            (lower(resource_id)=lower(op.value->>'subnetId') or (op.r->>'action'='forget' and lower(resource_id)=lower(op.value->>'managedNsgId')));
        else raise exception 'Inventory flag resolution changed'; end if;
      end loop;
      return null;
    end $$`.execute(db);
  await sql`do $$ begin execute format('alter function resolve_inventory_flag() set search_path to pg_catalog, %I, pg_temp',current_schema()); end $$`.execute(
    db,
  );
  await sql`revoke all on function resolve_inventory_flag() from public`.execute(
    db,
  );
  await sql`create trigger resolve_inventory_flag after insert on version_commit for each row execute function resolve_inventory_flag()`.execute(
    db,
  );
  await sql`create function queue_rehome_catch_up() returns trigger language plpgsql as $$
    begin
      insert into arm_deployment(environment_id,version)
        select distinct e.id,new.number from zone_operation o join environment e on e.id::text=o.pins#>>'{resolution,destination}' and e.deployment_mode='ARM'
        where o.set_id=new.set_id and o.pins#>>'{resolution,action}'='rehome' on conflict do nothing;
      return null;
    end $$`.execute(db);
  await sql`create constraint trigger queue_rehome_catch_up after insert on version_commit
    deferrable initially deferred for each row execute function queue_rehome_catch_up()`.execute(
    db,
  );
  await sql`alter table change_set add column inventory_adopt jsonb`.execute(
    db,
  );
  await sql`alter table change_set_preview add column read_inventory_adopt boolean not null default false`.execute(
    db,
  );
  await sql`create function require_inventory_adopt_reader() returns trigger language plpgsql as $$
    begin
      if (tg_table_name='version_commit' and exists(
          select from change_set s join environment e on e.tenant_id=s.tenant_id
          join inventory_poll p on p.environment_id=e.id and p.revision=e.revision and p.available
          where s.id=new.set_id and e.inventory='verified'))
         or exists(select from change_set where id=new.set_id and inventory_adopt is not null)
         or exists(select from zone_operation where set_id=new.set_id and pins ? 'resolution') then
        if tg_table_name='version_commit' then
          if current_setting('nsgfw.inventory_publication',true) is distinct from new.set_id::text then
            raise exception 'Commit requires inventory Adopt support';
          end if;
        elsif not coalesce((to_jsonb(new)->>'read_inventory_adopt')::boolean,false) then
          raise exception 'Preview requires inventory Adopt support';
        end if;
      end if;
      return new;
    end $$`.execute(db);
  for (const table of ["version_commit", "change_set_preview"])
    await sql`create trigger require_inventory_adopt_reader before insert on ${sql.table(table)}
      for each row execute function require_inventory_adopt_reader()`.execute(
      db,
    );
  await sql`create function inventory_flag_lease_guard() returns trigger language plpgsql as $$
    begin
      if current_setting('nsgfw.inventory_worker',true) is distinct from '037' then return null; end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger inventory_flag_lease before insert on arm_environment_lease for each row execute function inventory_flag_lease_guard()`.execute(
    db,
  );
  await sql`update arm_environment_lease set expires_at=clock_timestamp() where owner is not null and expires_at>clock_timestamp()`.execute(
    db,
  );
  await sql`do $$ declare p record; begin
    for p in select distinct grantee from information_schema.column_privileges
      where table_schema=current_schema() and table_name='arm_deployment' and column_name='prechecked' and privilege_type='UPDATE'
    loop execute format('grant update(inventory_skipped) on arm_deployment to %I',p.grantee); end loop;
  end $$`.execute(db);
  await sql`create function refresh_adopt_policy() returns trigger language plpgsql as $$
    begin
      if new.owner_id='tool:inventory-adopt' and new.inventory_adopt is not null then
        update change_set_submission set policy_pending=true where set_id=new.id and revision=new.revision;
      end if;
      return null;
    end $$`.execute(db);
  await sql`create trigger zz_refresh_adopt_policy after update of base_version on change_set for each row when (old.base_version<>new.base_version) execute function refresh_adopt_policy()`.execute(
    db,
  );
  await sql`do $$ declare p record; begin
    for p in select distinct case when a.grantee=0 then 'public' else quote_ident(pg_get_userbyid(a.grantee)) end role,a.privilege_type
      from pg_class c,lateral aclexplode(c.relacl) a where c.oid='network_observation'::regclass and a.grantee<>c.relowner
        and a.privilege_type in ('SELECT','INSERT')
    loop
      if p.privilege_type='SELECT' then execute format('grant select on inventory_poll,inventory_zone_flag to %s',p.role);
      else execute format('grant insert,update on inventory_poll to %s',p.role); end if;
    end loop;
  end $$`.execute(db);
}
