import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  // Serialize with publications, whose trigger this migration replaces.
  await sql`select pg_advisory_xact_lock(1314080582,69)`.execute(db);
  // Managed ASGs and memberships belong to a VNet, not to a Zone. Once their
  // subscription left an Environment, the first re-homed Zone of a VNet takes
  // them and their Drift to its new Environment. Otherwise they stay while a
  // Zone of the VNet is still flagged, and the tool releases them with the
  // last one: the old Environment can neither read nor write them.
  // The accepted markers of previous Instances follow their resources to the
  // Environment that writes them now (ADR 0019).
  await sql`create or replace function move_handover_resources(source uuid, dest uuid, ids text[]) returns void
    language sql security definer as $$
      with moved as (delete from recovery_handover_resource where environment_id=source and resource_id=any(ids) returning *)
      insert into recovery_handover_resource(environment_id,new_instance,resource_id,previous_instance,verified_at)
        select dest,new_instance,resource_id,previous_instance,verified_at from moved
        on conflict(environment_id,new_instance,resource_id) do update
          set previous_instance=excluded.previous_instance,verified_at=excluded.verified_at
    $$`.execute(db);
  await sql`create or replace function release_left_members(left_env uuid, homes jsonb, flagged text[]) returns void
    language plpgsql security definer as $$
    begin
      perform move_handover_resources(left_env,(homes->>h.vnet)::uuid,h.ids) from (
        select lower(m.value->>'vnetId') vnet,array_agg(lower(m.resource_id)) ids from deployed_member m
          where m.environment_id=left_env and m.kind='asg' and homes ? lower(m.value->>'vnetId')
            and not exists(select from environment_member s where s.environment_id=left_env
              and s.resource='/subscriptions/'||lower(split_part(m.resource_id,'/',3)))
          group by 1) h;
      update resource_drift d set environment_id=(homes->>r.vnet)::uuid,member=jsonb_set(d.member,'{environmentId}',homes->r.vnet)
        from left_member_drift(left_env) r where d.environment_id=left_env and d.kind=r.kind and d.resource_id=r.resource_id
        and homes ? r.vnet and not exists(select from resource_drift t
          where t.environment_id=(homes->>r.vnet)::uuid and t.kind=d.kind and t.resource_id=d.resource_id);
      delete from resource_drift d using left_member_drift(left_env) r
        where d.environment_id=left_env and d.kind=r.kind and d.resource_id=r.resource_id
        and (homes ? r.vnet or r.vnet is null or r.vnet<>all(flagged));
      insert into deployed_member(environment_id,kind,resource_id,value,arm_state,confirmed_at)
        select (homes->>lower(m.value->>'vnetId'))::uuid,m.kind,m.resource_id,
          jsonb_set(m.value,'{environmentId}',homes->lower(m.value->>'vnetId')),m.arm_state,m.confirmed_at
        from deployed_member m where m.environment_id=left_env and homes ? lower(m.value->>'vnetId')
          and not exists(select from environment_member s where s.environment_id=left_env
            and s.resource='/subscriptions/'||lower(split_part(m.resource_id,'/',3)))
        on conflict do nothing;
      delete from deployed_member m where m.environment_id=left_env
        and (homes ? lower(m.value->>'vnetId') or lower(m.value->>'vnetId')<>all(flagged))
        and not exists(select from environment_member s where s.environment_id=left_env
          and s.resource='/subscriptions/'||lower(split_part(m.resource_id,'/',3)));
    end $$`.execute(db);
  await sql`create or replace function left_member_drift(left_env uuid) returns table(kind text,resource_id text,vnet text)
    language sql stable security definer as $$
    select d.kind,d.resource_id,coalesce(lower(d.member->>'vnetId'),(select lower(m.value->>'vnetId') from deployed_member m
        where m.environment_id=d.environment_id and m.kind=d.kind and lower(m.resource_id)=d.resource_id limit 1))
      from resource_drift d where d.environment_id=left_env and d.kind in ('asg','nic')
      and not exists(select from environment_member s where s.environment_id=left_env
        and s.resource='/subscriptions/'||split_part(d.resource_id,'/',3))
    $$`.execute(db);
  // 037 with the member rows. A Zone this Version resolves is still active
  // here, because the trigger runs before the Version writes its values.
  await sql`create or replace function resolve_inventory_flag() returns trigger language plpgsql security definer as $$
    declare op record; dest uuid; homes jsonb := '{}'; left_env uuid; left_envs uuid[] := '{}';
    begin
      for op in select o.pins->'resolution' r,o.value candidate,f.value,f.environment_id,f.reason from zone_operation o
        join change_set s on s.id=o.set_id join inventory_zone_flag f on f.zone=o.zone_id and f.tenant_id=s.tenant_id
        where o.set_id=new.set_id and o.pins ? 'resolution' and o.revision<=new.revision
      loop
        if op.r->>'source'<>op.environment_id::text or exists(select from arm_resource_write w
          where w.status in ('inflight','uncertain') and (lower(w.resource_id) in(lower(op.value->>'subnetId'),lower(op.value->>'managedNsgId'))
            or (op.reason='subscriptionLeft' and w.environment_id=op.environment_id and w.kind in ('createAsg','deleteAsg','updateNic')
              and coalesce(lower(w.engine_value->>'vnetId'),member_resource_vnet(w.environment_id,w.resource_id))=lower(op.value->>'vnetId')))) then
          raise exception 'Inventory flag resolution must wait for stable ownership';
        end if;
        if op.r->>'action'='rehome' and op.reason='subscriptionLeft' then
          select e.id into strict dest from environment e join environment_member m on m.environment_id=e.id
            join environment source on source.id=op.environment_id and source.tenant_id=e.tenant_id and source.deployment_mode=e.deployment_mode
            where e.id=(op.r->>'destination')::uuid and e.id::text=op.candidate->>'environmentId' and e.inventory='verified'
              and m.resource='/subscriptions/'||lower(split_part(op.value->>'subnetId','/',3));
          update deployed_state set environment_id=dest where environment_id=op.environment_id and
            lower(resource_id) in(lower(op.value->>'subnetId'),lower(op.value->>'managedNsgId'));
          perform move_handover_resources(op.environment_id,dest,array[lower(op.value->>'managedNsgId')]);
          homes := homes||jsonb_build_object(lower(op.value->>'vnetId'),dest);
        elsif (op.r->>'action'='forget' and op.reason='subscriptionLeft') or (op.r->>'action'='remove' and op.reason='subnetDeleted') then
          delete from deployed_state where environment_id=op.environment_id and
            (lower(resource_id)=lower(op.value->>'subnetId') or (op.r->>'action'='forget' and lower(resource_id)=lower(op.value->>'managedNsgId')));
        else raise exception 'Inventory flag resolution changed'; end if;
        if op.reason='subscriptionLeft' then left_envs := left_envs||op.environment_id; end if;
      end loop;
      foreach left_env in array left_envs loop
        perform release_left_members(left_env,homes,array(select lower(z.value->>'vnetId') from rule_base_value z
          where z.kind='zone' and z.end_version is null and z.value->>'environmentId'=left_env::text
            and not exists(select from zone_operation o where o.set_id=new.set_id and o.zone_id=z.id
              and o.pins ? 'resolution' and o.revision<=new.revision)));
      end loop;
      return null;
    end $$`.execute(db);
  for (const signature of [
    "move_handover_resources(uuid,uuid,text[])",
    "release_left_members(uuid,jsonb,text[])",
    "left_member_drift(uuid)",
    "resolve_inventory_flag()",
  ])
    await sql`do $$ begin execute format('alter function %s set search_path to pg_catalog, %I, pg_temp',${sql.lit(signature)},current_schema()); end $$`.execute(
      db,
    );
  await sql`revoke all on function move_handover_resources(uuid,uuid,text[]),release_left_members(uuid,jsonb,text[]),left_member_drift(uuid) from public`.execute(
    db,
  );
  // Flags that were resolved before: the active Zones show where a VNet went.
  await sql`do $$ declare e record; begin
    for e in select id from environment where inventory='verified'
    loop
      perform release_left_members(e.id,
        (select coalesce(jsonb_object_agg(lower(z.value->>'vnetId'),z.value->>'environmentId'),'{}') from rule_base_value z
          join environment_member s on s.environment_id::text=z.value->>'environmentId'
            and s.resource='/subscriptions/'||lower(split_part(z.value->>'subnetId','/',3))
          where z.kind='zone' and z.end_version is null and s.environment_id<>e.id),
        array(select lower(z.value->>'vnetId') from rule_base_value z
          where z.kind='zone' and z.end_version is null and z.value->>'environmentId'=e.id::text));
    end loop;
  end $$`.execute(db);
}
