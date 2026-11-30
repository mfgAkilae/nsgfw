import { sql, type Kysely } from "kysely";
import { armWriteTimeoutMs } from "@nsgfw/model/environments";

export async function installManagedAsgExecutionFence(db: Kysely<unknown>) {
  // Deployed 039b replicas retain their 15-second wire deadline on upgrade.
  const permitWindowMs = Math.max(15_000, armWriteTimeoutMs);
  // An 039b worker plans for the entire tenant even when it claims just one
  // Environment. Record the capability on the claim, including UPSERT takeover.
  await sql`alter table arm_environment_lease add column managed_asg_planner boolean not null default false,
    add column managed_asg_takeover_at timestamptz`.execute(db);
  // A pre-migration takeover may already have closed or recycled its regional
  // slot while the old transport still holds the Recovery dispatch lock.
  await sql`with history as (
    select l.environment_id,coalesce(max(b.closed_at),'-infinity') as cutoff
    from arm_environment_lease l left join arm_write_budget b using(environment_id) group by l.environment_id
  ) update arm_environment_lease l set managed_asg_takeover_at=h.cutoff from history h where h.environment_id=l.environment_id`.execute(
    db,
  );
  await sql`create index arm_open_write_reservations on arm_write_budget(environment_id)
    where reserved_at is not null and closed_at is null`.execute(db);
  await sql`create function managed_asg_claim() returns trigger language plpgsql security definer as $$
    begin
      new.managed_asg_planner := current_setting('nsgfw.managed_asg_planner',true) is not distinct from '039c';
      if not new.managed_asg_planner and new.owner is not null and exists (
        select from environment own join environment peer on peer.tenant_id=own.tenant_id
        join version_fact f on f.kind='managedAsgHold' and f.end_version is null and f.id=peer.id::text
        where own.id=new.environment_id) then return null; end if;
      if tg_op='UPDATE' and old.owner is not null and new.owner is not null and old.owner<>new.owner
        and exists(select from arm_write_budget where environment_id=new.environment_id and reserved_at is not null and closed_at is null)
      then new.managed_asg_takeover_at:=clock_timestamp(); end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger managed_asg_claim before insert or update of owner on arm_environment_lease
    for each row execute function managed_asg_claim()`.execute(db);

  await sql`create function managed_asg_overwrite_held(env uuid) returns boolean language sql stable security definer as $$
    select exists(select from version_fact where kind='managedAsgHold' and id=env::text and end_version is null)
      or exists(select from arm_resource_write w where w.environment_id=env
        and w.version=(select max(j.version) from arm_deployment j where j.environment_id=env)
        and w.status='failed' and w.error='Managed ASG member steps required.')
    $$`.execute(db);
  await sql`create function hold_managed_asg_overwrite() returns trigger language plpgsql as $$
    begin
      if managed_asg_overwrite_held(new.environment_id) then return null; end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger managed_asg_overwrite before insert on drift_overwrite
    for each row execute function hold_managed_asg_overwrite()`.execute(db);
  await sql`create function hold_managed_asg_write() returns trigger language plpgsql security definer as $$
    begin
      if new.id like 'overwrite/%' and tg_op='INSERT' and managed_asg_overwrite_held(new.environment_id) then return null; end if;
      if new.status='pending' and ((tg_op='UPDATE' and old.error='Managed ASG member steps required.') or exists(
        select from version_fact where kind='managedAsgHold' and id=new.environment_id::text and end_version is null
        and (value->'resources') ? lower(new.resource_id))) then
        new.status:='failed'; new.error:='Managed ASG member steps required.';
      end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger managed_asg_write before insert or update of status on arm_resource_write
    for each row execute function hold_managed_asg_write()`.execute(db);

  await sql`create function hold_managed_asg_job() returns trigger language plpgsql security definer as $$
    begin
      if new.status='deployed' and exists(select from version_fact where kind='managedAsgHold'
        and id=new.environment_id::text and end_version is null) then
        new.status:='failed'; new.error:='Managed ASG member steps required.';
      end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger managed_asg_job before update of status on arm_deployment for each row execute function hold_managed_asg_job()`.execute(
    db,
  );
  // Publication and lease acquisition already serialize on publicationLock.
  // A worker reserves before its last permit and closes after the Recovery
  // dispatch callback. An issued permit can be waiting OUTSIDE the Recovery
  // lock. Its monotonic deadline starts before that last publicationLock.
  await sql`create function queue_managed_asg_jobs() returns trigger language plpgsql security definer as $$
    declare tenant text; lease_end timestamptz; takeover timestamptz;
      permit_window constant interval := interval '1 millisecond' * ${sql.lit(permitWindowMs)};
    begin
      if not exists(select from version_fact where kind='managedAsgHold' and (first_version=new.number or end_version=new.number)) then return null; end if;
      select tenant_id into strict tenant from change_set where id=new.set_id;
      select max(l.expires_at) into lease_end from arm_write_budget b
        join arm_environment_lease l on l.environment_id=b.environment_id
        join environment e on e.id=b.environment_id where e.tenant_id=tenant and b.reserved_at is not null and b.closed_at is null;
      select max(l.managed_asg_takeover_at) into takeover from arm_environment_lease l
        join environment e on e.id=l.environment_id where e.tenant_id=tenant;
      if lease_end is not null or takeover is not null then
        -- A live holder closes its intent after transport. A dead holder's
        -- final barrier preceded its lease expiry or a subsequent takeover,
        -- even if its regional slot was reserved long before audit delivery.
        if greatest(lease_end,takeover)+permit_window>clock_timestamp() then
          raise exception 'Managed ASG publication awaits an ARM write permit' using errcode='55P03';
        end if;
        -- Recovery Overwrite can need access locks held by the publisher.
        -- Never wait for its shared lock. Keep exclusive ownership to commit.
        if not pg_try_advisory_xact_lock(1314080582,95) then
          raise exception 'Managed ASG publication awaits an ARM send' using errcode='55P03';
        end if;
      end if;
      update arm_environment_lease l set managed_asg_takeover_at=null from environment e
        where e.id=l.environment_id and e.tenant_id=tenant and l.managed_asg_takeover_at is not null;
      update arm_environment_lease l set expires_at=clock_timestamp() from environment e where e.id=l.environment_id
        and e.tenant_id=tenant and l.owner is not null and not l.managed_asg_planner and l.expires_at>clock_timestamp();
      insert into arm_deployment(environment_id,version)
        select e.id,new.number from environment e where e.tenant_id=tenant and e.deployment_mode='ARM' and (
          exists(select from version_fact f where f.kind='managedAsgHold' and f.id=e.id::text and (f.first_version=new.number or f.end_version=new.number))
          or exists(select from arm_resource_write w where w.environment_id=e.id and w.status in ('pending','inflight','uncertain'))
          or exists(select from drift_overwrite q where q.environment_id=e.id and not q.consumed))
        on conflict do nothing;
      return null;
    end $$`.execute(db);
  await sql`create constraint trigger queue_managed_asg_jobs after insert on version_commit
    deferrable initially deferred for each row execute function queue_managed_asg_jobs()`.execute(
    db,
  );
  for (const signature of [
    "require_managed_asg_reader()",
    "managed_asg_claim()",
    "managed_asg_overwrite_held(uuid)",
    "hold_managed_asg_overwrite()",
    "hold_managed_asg_write()",
    "hold_managed_asg_job()",
    "queue_managed_asg_jobs()",
  ])
    await sql`do $$ begin execute format('alter function %s set search_path to pg_catalog, %I, pg_temp',${sql.lit(signature)},current_schema()); end $$`.execute(
      db,
    );
}
