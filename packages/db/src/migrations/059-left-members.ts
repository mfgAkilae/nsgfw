import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  // Serialize with publications, whose trigger this migration replaces.
  await sql`select pg_advisory_xact_lock(1314080582,69)`.execute(db);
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
  // Managed ASGs and memberships belong to a VNet, not to a Zone. Once their
  // subscription left an Environment, they and their Drift move to the new
  // home of their VNet. Only a person who forgets the last flagged Zone of a
  // VNet deletes them.
  await sql`create or replace function release_left_members(left_env uuid, homes jsonb, forgotten text[]) returns void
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
        and (homes ? r.vnet or r.vnet=any(forgotten));
      insert into deployed_member(environment_id,kind,resource_id,value,arm_state,confirmed_at)
        select (homes->>lower(m.value->>'vnetId'))::uuid,m.kind,m.resource_id,
          jsonb_set(m.value,'{environmentId}',homes->lower(m.value->>'vnetId')),m.arm_state,m.confirmed_at
        from deployed_member m where m.environment_id=left_env and homes ? lower(m.value->>'vnetId')
          and not exists(select from environment_member s where s.environment_id=left_env
            and s.resource='/subscriptions/'||lower(split_part(m.resource_id,'/',3)))
        on conflict do nothing;
      delete from deployed_member m where m.environment_id=left_env
        and (homes ? lower(m.value->>'vnetId') or lower(m.value->>'vnetId')=any(forgotten))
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
  // A VNet without an active Zone has no flag that someone could resolve, and
  // this migration skips an Environment that is unreadable now. Every
  // complete inventory read of a verified Environment therefore moves what
  // left it. The active Zones of a VNet show the Environment it went to;
  // without one it is the Environment of the same Deployment mode that holds
  // the subscription. A flagged Zone, a destination without a verified
  // inventory and a write that Azure can still take keep the rows. Without a
  // destination they stay too, because Azure keeps the ASGs and the
  // subscription can return: the tool leaves them out of the checks and plans
  // of the old Environment, and nobody can resolve their Drift there.
  await sql`create or replace function active_zone(vnet text, env uuid default null) returns boolean
    language sql stable as $$
    select exists(select from rule_base_value z where z.kind='zone' and z.end_version is null
      and lower(z.value->>'vnetId')=vnet and (env is null or z.value->>'environmentId'=env::text))
    $$`.execute(db);
  await sql`create or replace function release_unflagged_members(left_env uuid) returns void
    language plpgsql security definer as $$
    declare homes jsonb; busy text[];
    begin
      if not exists(select from environment where id=left_env and inventory='verified')
        or not exists(select from (select resource_id from deployed_member where environment_id=left_env
            union all select resource_id from resource_drift where environment_id=left_env and kind in ('asg','nic')) r
          where not exists(select from environment_member s where s.environment_id=left_env
            and s.resource='/subscriptions/'||lower(split_part(r.resource_id,'/',3)))) then
        return;
      end if;
      select array_agg(coalesce(lower(w.engine_value->>'vnetId'),member_resource_vnet(w.environment_id,w.resource_id))) into busy
        from arm_resource_write w where w.environment_id=left_env and w.status in ('inflight','uncertain')
          and w.kind in ('createAsg','deleteAsg','updateNic');
      if array_position(busy,null) is not null then return; end if;
      select coalesce(jsonb_object_agg(v.vnet,v.dest) filter (where v.dest is not null),'{}') into homes
        from (select m.vnet,(select e.id from environment e join environment old on old.id=left_env and old.tenant_id=e.tenant_id
            join environment_member s on s.environment_id=e.id and s.resource='/subscriptions/'||split_part(m.vnet,'/',3)
            where e.id<>left_env and e.inventory='verified' and case when active_zone(m.vnet)
              then active_zone(m.vnet,e.id) else e.deployment_mode=old.deployment_mode end limit 1) dest
          from (select distinct lower(value->>'vnetId') vnet from deployed_member where environment_id=left_env) m
          where m.vnet<>all(coalesce(busy,'{}'))) v;
      perform release_left_members(left_env,homes,'{}');
      delete from resource_drift d using left_member_drift(left_env) r
        where d.environment_id=left_env and d.kind=r.kind and d.resource_id=r.resource_id
        and (r.vnet is null or r.vnet<>all(coalesce(busy,'{}')) and not active_zone(r.vnet));
    end $$`.execute(db);
  await sql`create or replace function release_members_on_read() returns trigger
    language plpgsql security definer as $$
    begin
      perform release_unflagged_members(new.environment_id);
      return null;
    end $$`.execute(db);
  // The read holds the publication lock, like every writer of these rows.
  await sql`create or replace trigger release_members_on_read after insert or update of observed_at on network_observation
    for each row when (new.complete) execute function release_members_on_read()`.execute(
    db,
  );
  // 037 with the member rows. A Zone this Version resolves is still active
  // here, because the trigger runs before the Version writes its values.
  await sql`create or replace function resolve_inventory_flag() returns trigger language plpgsql security definer as $$
    declare op record; dest uuid; homes jsonb := '{}'; left_env uuid; left_envs uuid[] := '{}'; forgotten text[] := '{}';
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
          if op.r->>'action'='forget' then forgotten := forgotten||lower(op.value->>'vnetId'); end if;
        else raise exception 'Inventory flag resolution changed'; end if;
        if op.reason='subscriptionLeft' then left_envs := left_envs||op.environment_id; end if;
      end loop;
      foreach left_env in array left_envs loop
        perform release_left_members(left_env,homes,array(select f.vnet from unnest(forgotten) f(vnet)
          where not exists(select from rule_base_value z where z.kind='zone' and z.end_version is null
            and z.value->>'environmentId'=left_env::text and lower(z.value->>'vnetId')=f.vnet
            and not exists(select from zone_operation o where o.set_id=new.set_id and o.zone_id=z.id
              and o.pins ? 'resolution' and o.revision<=new.revision))));
      end loop;
      return null;
    end $$`.execute(db);
  for (const signature of [
    "move_handover_resources(uuid,uuid,text[])",
    "release_left_members(uuid,jsonb,text[])",
    "left_member_drift(uuid)",
    "active_zone(text,uuid)",
    "release_unflagged_members(uuid)",
    "release_members_on_read()",
    "resolve_inventory_flag()",
  ])
    await sql`do $$ begin execute format('alter function %s set search_path to pg_catalog, %I, pg_temp',${sql.lit(signature)},current_schema()); end $$`.execute(
      db,
    );
  await sql`revoke all on function move_handover_resources(uuid,uuid,text[]),release_left_members(uuid,jsonb,text[]),left_member_drift(uuid),active_zone(text,uuid),release_unflagged_members(uuid),release_members_on_read() from public`.execute(
    db,
  );
  // Flags that were resolved before.
  await sql`do $$ begin
    perform release_unflagged_members(id) from environment where inventory='verified';
  end $$`.execute(db);
}
