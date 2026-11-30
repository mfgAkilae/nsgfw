import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  // Drift of a Managed ASG and of the Managed ASG membership of a network
  // interface. A 042 worker reads only nsg and subnet Drift and removes the
  // other rows on its next poll; the next current poll finds them again.
  await sql`alter table resource_drift drop constraint if exists resource_drift_kind_check`.execute(
    db,
  );
  await sql`alter table resource_drift add constraint resource_drift_kind_check
    check (kind in ('nsg','subnet','asg','nic'))`.execute(db);
  // The network interface a membership Drift is about: its VNet, IPv4
  // addresses and region, also when the tool never wrote it.
  await sql`alter table resource_drift add column if not exists member jsonb`.execute(
    db,
  );
  // A network interface with open membership Drift confirms no peer wait.
  await sql`create or replace view peer_write_confirmation as select s.environment_id,lower(s.resource_id) resource,
    sha256(convert_to(s.value::text,'UTF8')) target_hash,s.confirmed_at from deployed_state s
    join environment_member m on m.environment_id=s.environment_id and m.resource='/subscriptions/'||lower(split_part(s.resource_id,'/',3))
    where s.confirmed_at is not null
      and not exists(select from arm_resource_write active where active.environment_id=s.environment_id
        and lower(active.resource_id)=lower(s.resource_id) and active.status in ('inflight','uncertain'))
      and not exists(select from recovery_handover h where h.environment_id=s.environment_id and h.confirmed_at is null) and not exists(select from resource_drift d where
      d.environment_id=s.environment_id and d.kind=s.kind and d.resource_id=lower(s.resource_id))
    union all select s.environment_id,lower(s.resource_id),sha256(convert_to(s.value::text,'UTF8')),s.confirmed_at from deployed_member s
    join environment_member m on m.environment_id=s.environment_id and m.resource='/subscriptions/'||lower(split_part(s.resource_id,'/',3))
    where s.confirmed_at is not null
      and not exists(select from arm_resource_write active where active.environment_id=s.environment_id
        and lower(active.resource_id)=lower(s.resource_id) and active.status in ('inflight','uncertain'))
      and not exists(select from recovery_handover h where h.environment_id=s.environment_id and h.confirmed_at is null)
      and not exists(select from resource_drift d where
      d.environment_id=s.environment_id and d.kind=s.kind and d.resource_id=lower(s.resource_id))`.execute(
    db,
  );
  // An Overwrite of a network interface restores the membership Drift of
  // every network interface in its VNet, as the person reviewed it.
  await sql`alter table drift_overwrite add column if not exists members jsonb`.execute(
    db,
  );
  // A 042 worker drops membership Overwrites. It cannot claim while one is
  // open, and while it holds the lease no membership Overwrite is accepted.
  await sql`alter table arm_environment_lease add column if not exists member_overwrite boolean not null default false`.execute(
    db,
  );
  await sql`create or replace function member_overwrite_claim() returns trigger language plpgsql security definer as $$
    begin
      if new.owner is null or (tg_op='UPDATE' and old.owner is not distinct from new.owner) then return new; end if;
      new.member_overwrite := coalesce(current_setting('nsgfw.member_overwrite',true)='047',false);
      if not new.member_overwrite and (exists(select from drift_overwrite q join resource_drift d
          on d.environment_id=q.environment_id and d.resource_id=q.resource_id
          where q.environment_id=new.environment_id and not q.consumed and d.kind in ('asg','nic'))
        or exists(select from arm_resource_write w where w.environment_id=new.environment_id and w.id like 'overwrite/%'
          and w.kind in ('createAsg','deleteAsg','updateNic') and w.status in ('pending','inflight','uncertain'))) then
        return null;
      end if;
      return new;
    end $$`.execute(db);
  await sql`drop trigger if exists member_overwrite_claim on arm_environment_lease`.execute(
    db,
  );
  await sql`create trigger member_overwrite_claim before insert or update of owner on arm_environment_lease
    for each row execute function member_overwrite_claim()`.execute(db);
  await sql`create or replace function member_overwrite_held(env uuid) returns boolean language sql stable security definer as $$
    select exists(select from arm_environment_lease where environment_id=env and owner is not null
      and expires_at>clock_timestamp() and not member_overwrite)
    $$`.execute(db);
  // The VNet of a subnet, Managed NSG, network interface or Managed ASG.
  await sql`create or replace function member_resource_vnet(env uuid, resource text) returns text language sql stable security definer as $$
    select coalesce(case when lower(resource) like '%/subnets/%' then split_part(lower(resource),'/subnets/',1) end,
      (select lower(m.value->>'vnetId') from deployed_member m where m.environment_id=env and lower(m.resource_id)=lower(resource) limit 1),
      (select lower(z.value->>'vnetId') from rule_base_value z where z.kind='zone' and z.value->>'environmentId'=env::text
        and lower(z.value->>'managedNsgId')=lower(resource) order by z.end_version desc nulls first limit 1))
    $$`.execute(db);
  // A membership Overwrite plans from the Deployed NSGs and the Azure
  // membership of its VNet. NSG Drift, an unfinished write (an unknown VNet
  // counts) or another membership Overwrite there holds it. A Managed ASG an
  // Overwrite puts back is a dependency of the joins instead. An unsent write
  // of a failed Deployment runs only after a Retry, which waits for the
  // Overwrite; counting it would hold the Overwrite that clears its Drift.
  await sql`create or replace function member_overwrite_lock(env uuid, vnet text, skip uuid) returns boolean language sql stable security definer as $$
    select exists(select from resource_drift x where x.environment_id=env and x.kind in ('nsg','subnet')
        and coalesce(member_resource_vnet(env,x.resource_id),vnet)=vnet)
      or exists(select from arm_resource_write w where w.environment_id=env and w.status in ('pending','inflight','uncertain')
        and not (w.kind='createAsg' and w.id like 'overwrite/%')
        and not (w.status='pending' and w.id not like 'overwrite/%' and exists(select from arm_deployment d
          where d.environment_id=w.environment_id and d.version=w.version and d.status='failed'))
        and coalesce(lower(w.engine_value->>'vnetId'),member_resource_vnet(env,w.resource_id),vnet)=vnet)
      or exists(select from drift_overwrite q join resource_drift x on x.environment_id=q.environment_id and x.resource_id=q.resource_id
        where q.environment_id=env and not q.consumed and q.id is distinct from skip and x.kind='nic' and lower(x.member->>'vnetId')=vnet)
    $$`.execute(db);
  // Membership Drift an Overwrite can resolve, or a membership write in the
  // VNet, holds an NSG Overwrite there for the same reason.
  await sql`create or replace function nsg_overwrite_lock(env uuid, vnet text) returns boolean language sql stable security definer as $$
    select exists(select from resource_drift x where x.environment_id=env and x.kind in ('nic','asg')
        and lower(x.member->>'vnetId')=vnet and x.member->>'privateEndpoint' is null
        and not (x.kind='nic' and x.differences @> '[{"field":"resource"}]'::jsonb))
      or exists(select from arm_resource_write w where w.environment_id=env and w.status in ('pending','inflight','uncertain')
        and w.kind in ('createAsg','deleteAsg','updateNic')
        and coalesce(lower(w.engine_value->>'vnetId'),member_resource_vnet(env,w.resource_id),vnet)=vnet)
    $$`.execute(db);
  for (const signature of [
    "member_overwrite_claim()",
    "member_overwrite_held(uuid)",
    "member_resource_vnet(uuid,text)",
    "member_overwrite_lock(uuid,text,uuid)",
    "nsg_overwrite_lock(uuid,text)",
  ])
    await sql`do $$ begin execute format('alter function %s set search_path to pg_catalog, %I, pg_temp',${sql.lit(signature)},current_schema()); end $$`.execute(
      db,
    );
  // A new Managed ASG in the VNet only widens the checkpoint of a network
  // interface; its Drift is the same and raises no new alert.
  await sql`drop trigger if exists alert_drift_change on resource_drift`.execute(
    db,
  );
  await sql`create trigger alert_drift_change after update on resource_drift for each row
    when((old.baseline - 'managed') is distinct from (new.baseline - 'managed') or old.differences is distinct from new.differences)
    execute function capture_alert('newDrift')`.execute(db);
}
