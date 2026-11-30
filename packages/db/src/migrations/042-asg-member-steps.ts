import { sql, type Kysely } from "kysely";

export const memberStepsRequired = "Managed ASG member steps required.";

export async function up(db: Kysely<unknown>) {
  // Managed ASGs and IPv4 memberships the tool has written. A 039c replica
  // never reads this table, so its NSG and subnet checkpoints stay unchanged.
  // A network interface that left every Managed ASG keeps a row without
  // ASGs: a peer write order edge can wait for that empty membership.
  await sql`create table deployed_member (
    environment_id uuid not null references environment(id), kind text not null check (kind in ('asg','nic')),
    resource_id text not null, value jsonb not null, arm_state jsonb not null, confirmed_at timestamptz,
    primary key(environment_id,kind,resource_id)
  )`.execute(db);
  await sql`do $$ declare entry record; begin
    for entry in select distinct a.grantee,a.privilege_type from pg_class c,lateral aclexplode(c.relacl) a
      where c.oid='deployed_state'::regclass and a.grantee<>c.relowner and a.privilege_type in ('SELECT','INSERT','UPDATE','DELETE')
    loop execute format('grant %s on deployed_member to %s',entry.privilege_type,
      case when entry.grantee=0 then 'public' else quote_ident(pg_get_userbyid(entry.grantee)) end); end loop;
  end $$`.execute(db);
  // The baseline a member write expects right before it is sent. It differs
  // from the Deployed state for the second write on a network interface.
  await sql`alter table arm_resource_write add column member_baseline jsonb`.execute(
    db,
  );
  await sql`alter table arm_deployment add column member_steps_planned boolean not null default false`.execute(
    db,
  );
  // Like the write order cycle, the flows of a member step that cannot be
  // ordered stay out of the error and the Audit log (ADR 0023).
  await sql`alter table arm_deployment add column member_step_flows jsonb`.execute(
    db,
  );
  // A peer write order edge can end at a membership write in another Environment.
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
      and not exists(select from recovery_handover h where h.environment_id=s.environment_id and h.confirmed_at is null)`.execute(
    db,
  );
  // Only a worker that executes member steps may plan past a hold. A 039c
  // worker keeps failing held writes, and it cannot claim an Environment of a
  // tenant with an open hold or membership work, so it never sends an NSG
  // write that a member step must precede.
  const executor = sql`current_setting('nsgfw.managed_asg_planner',true) is not distinct from '042'`;
  await sql`create or replace function managed_asg_claim() returns trigger language plpgsql security definer as $$
    begin
      new.managed_asg_planner := coalesce(current_setting('nsgfw.managed_asg_planner',true) in ('039c','042'),false);
      if not ${executor} and new.owner is not null and (exists (
        select from environment own join environment peer on peer.tenant_id=own.tenant_id
        join managed_asg_hold f on f.end_version is null and f.id=peer.id::text
        where own.id=new.environment_id) or exists (
        select from environment own join environment peer on peer.tenant_id=own.tenant_id
        join arm_resource_write w on w.environment_id=peer.id and w.kind in ('createAsg','deleteAsg','updateNic')
          and w.status in ('pending','inflight','uncertain')
        where own.id=new.environment_id)) then return null; end if;
      if tg_op='UPDATE' and old.owner is not null and new.owner is not null and old.owner<>new.owner
        and exists(select from arm_write_budget where environment_id=new.environment_id and reserved_at is not null and closed_at is null)
      then new.managed_asg_takeover_at:=clock_timestamp(); end if;
      return new;
    end $$`.execute(db);
  // From 042 the hold fences 039c workers only. An Overwrite restores the
  // Deployed NSG, and member steps keep it consistent with the confirmed
  // membership. Overwriting membership itself is #202.
  await sql`create or replace function managed_asg_overwrite_held(env uuid) returns boolean language sql stable security definer as $$
    select not (${executor} and exists(select from environment where id=env and deployment_mode='ARM'))
      and (exists(select from managed_asg_hold where id=env::text and end_version is null)
        or exists(select from arm_resource_write w where w.environment_id=env
          and w.version=(select max(j.version) from arm_deployment j where j.environment_id=env)
          and w.status='failed' and w.error=${sql.lit(memberStepsRequired)}))
    $$`.execute(db);
  await sql`create or replace function hold_managed_asg_write() returns trigger language plpgsql security definer as $$
    begin
      if new.id like 'overwrite/%' and tg_op='INSERT' and managed_asg_overwrite_held(new.environment_id) then return null; end if;
      if ${executor} then return new; end if;
      if new.status='pending' and ((tg_op='UPDATE' and old.error=${sql.lit(memberStepsRequired)}) or exists(
        select from managed_asg_hold where id=new.environment_id::text and end_version is null
        and (value->'resources') ? lower(new.resource_id))) then
        new.status:='failed'; new.error:=${sql.lit(memberStepsRequired)};
      end if;
      return new;
    end $$`.execute(db);
  await sql`create or replace function hold_managed_asg_job() returns trigger language plpgsql security definer as $$
    begin
      if not ${executor} and new.status='deployed' and exists(select from managed_asg_hold where id=new.environment_id::text and end_version is null) then
        new.status:='failed'; new.error:=${sql.lit(memberStepsRequired)};
      end if;
      return new;
    end $$`.execute(db);
  for (const signature of [
    "managed_asg_claim()",
    "managed_asg_overwrite_held(uuid)",
    "hold_managed_asg_write()",
    "hold_managed_asg_job()",
  ])
    await sql`do $$ begin execute format('alter function %s set search_path to pg_catalog, %I, pg_temp',${sql.lit(signature)},current_schema()); end $$`.execute(
      db,
    );
}
