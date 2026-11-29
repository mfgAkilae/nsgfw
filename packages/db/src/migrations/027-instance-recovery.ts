import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`create table instance_recovery (singleton boolean primary key default true check(singleton),
    checked_at timestamptz, check_pending boolean not null default true,
    since timestamptz, reason text, object_id uuid, client_id uuid,
    identity_pending boolean not null default false, observed_object_id uuid, observed_client_id uuid,
    pending_marker text, handled_markers text[] not null default array[]::text[], azure_version integer, version_floor bigint not null default 1)`.execute(
    db,
  );
  await sql`insert into instance_recovery default values`.execute(db);
  // Carry the serving roles forward when the migration runs after runtime grants.
  await sql`do $$ declare principal name; begin
    for principal in select distinct r.rolname from pg_class c,
      lateral aclexplode(c.relacl) g join pg_roles r on r.oid=g.grantee
      where c.oid in ('auth_session'::regclass,'rule_expiry_action'::regclass) and
      g.grantee<>c.relowner and g.privilege_type='INSERT'
    loop execute format('grant select,update(checked_at,check_pending,since,reason,object_id,client_id,identity_pending,observed_object_id,observed_client_id,pending_marker,handled_markers,azure_version,version_floor) on instance_recovery to %I',principal);
    end loop;
  end $$`.execute(db);
  // Older APIs have no bearer gate. Hide restored assignments from them while
  // fenced. Their independent Entra InstanceAdmin claim remains authoritative.
  await sql`alter table scope_assignment enable row level security`.execute(db);
  await sql`create policy recovery_api_generation on scope_assignment using (
    current_setting('application_name')='nsgfw-recovery-aware' or exists(select from instance_recovery
      where since is null and not check_pending and checked_at>clock_timestamp()-interval '24 hours'))`.execute(
    db,
  );
  // Drain older leases. An already issued, time-limited wire permit is in flight.
  await sql`lock table arm_environment_lease in exclusive mode`.execute(db);
  await sql`create function recovery_worker_generation() returns trigger language plpgsql as $$
    begin
      if current_setting('nsgfw.recovery_worker',true) is distinct from '027' then return null; end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger require_recovery_worker before insert on arm_environment_lease
    for each row execute function recovery_worker_generation()`.execute(db);
  await sql`update arm_environment_lease set expires_at=clock_timestamp() where expires_at>clock_timestamp()`.execute(
    db,
  );
  // Also enforce the publication fence for binaries that predate this migration.
  await sql`create function recovery_publication_guard() returns trigger language plpgsql as $$
    declare state instance_recovery%rowtype; begin
      select * into strict state from instance_recovery for share;
      if state.since is not null or state.check_pending or state.checked_at is null or state.checked_at<=clock_timestamp()-interval '24 hours' or new.number<state.version_floor then
        raise exception 'Recovery check prevents publication'; end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger recovery_publication before insert on rule_base_version for each row execute function recovery_publication_guard()`.execute(
    db,
  );
  await sql`create function recovery_session_guard() returns trigger language plpgsql as $$
    begin
      if (select since is not null or check_pending or checked_at is null or checked_at<=clock_timestamp()-interval '24 hours' from instance_recovery for share) and not new.instance_admin then
        raise exception 'Recovery requires InstanceAdmin'; end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger recovery_session before insert on auth_session for each row execute function recovery_session_guard()`.execute(
    db,
  );
}
