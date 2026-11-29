import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  // The original 030 ledger entry predates automatic-request replacement.
  await sql`do $$ declare principal name; begin
    if not exists(select from pg_attribute where attrelid='drift_overwrite'::regclass
        and attname='replaces' and not attisdropped) then
      alter table drift_overwrite add column replaces uuid unique references drift_overwrite(id);
      drop index drift_overwrite_pending;
      create unique index drift_overwrite_pending on drift_overwrite(environment_id,resource_id,automatic) where not consumed;
      for principal in select distinct grantee from information_schema.column_privileges
        where table_schema=current_schema() and table_name='drift_overwrite' and column_name='automatic'
          and privilege_type='INSERT' and grantee not in (current_user,'PUBLIC')
      loop execute format('grant insert(replaces) on drift_overwrite to %I',principal); end loop;
    end if;
  end $$`.execute(db);
  await sql`alter table instance_recovery add column acknowledged_version integer`.execute(
    db,
  );
  await sql`create table recovery_handover (
    environment_id uuid primary key references environment on delete cascade,
    previous_instance uuid not null, previous_instances uuid[] not null, new_instance uuid not null, copied_through integer not null,
    approved_actor uuid, approved_by text, confirmed_at timestamptz)`.execute(
    db,
  );
  await sql`create table recovery_handover_resource (
    environment_id uuid references environment on delete cascade, new_instance uuid,resource_id text,
    previous_instance uuid not null, verified_at timestamptz,primary key(environment_id,new_instance,resource_id))`.execute(
    db,
  );
  await sql`create table recovery_difference_snapshot (
    singleton boolean primary key check(singleton),recovery_since timestamptz not null,
    observed_at timestamptz not null,differences jsonb not null)`.execute(db);
  await sql`create table recovery_adopted_field (
    recovery_since timestamptz not null,environment_id uuid references environment,resource_id text not null,
    difference jsonb not null,set_id uuid references change_set,primary key(set_id,resource_id))`.execute(
    db,
  );
  await sql`create table recovery_difference_decision (
    environment_id uuid references environment on delete cascade, recovery_since timestamptz,
    revision text, resource_id text not null, primary key(environment_id,recovery_since,revision))`.execute(
    db,
  );
  // Older workers do not know about Handover. Keep them out of fenced Environments, too.
  await sql`create function recovery_handover_lease_guard() returns trigger language plpgsql as $$
    begin
      if exists(select from recovery_handover where environment_id=new.environment_id and (confirmed_at is null or current_setting('nsgfw.handover_worker',true) is distinct from '031')) then return null; end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger recovery_handover_lease before insert on arm_environment_lease
    for each row execute function recovery_handover_lease_guard()`.execute(db);
  // The API cannot edit deployed ARM state. Transfer only the old marker on confirmed Handover.
  await sql`create function record_handover_marker() returns trigger language plpgsql security definer
    set search_path from current as $$
    begin
      update deployed_state set arm_state=jsonb_set(arm_state,'{tags,nsgfw-managed-by}',to_jsonb(new.new_instance::text),false)
        where environment_id=new.environment_id and (arm_state#>>'{tags,nsgfw-managed-by}')=any(new.previous_instances::text[]);
      return null;
    end $$`.execute(db);
  await sql`do $$ begin execute format('alter function record_handover_marker() set search_path to pg_catalog, %I, pg_temp',current_schema()); end $$`.execute(
    db,
  );
  await sql`revoke all on function record_handover_marker() from public`.execute(
    db,
  );
  await sql`create trigger record_handover_marker after update of confirmed_at on recovery_handover
    for each row when (old.confirmed_at is null and new.confirmed_at is not null) execute function record_handover_marker()`.execute(
    db,
  );
  await sql`do $$ declare principal name; begin
    for principal in select grantee from information_schema.column_privileges
      where table_schema=current_schema() and table_name='instance_recovery'
        and column_name='since' and privilege_type='UPDATE'
    loop
      execute format('grant select on recovery_handover to %I',principal);
      if not has_table_privilege(principal,'arm_resource_write','UPDATE') then
      execute format('grant select,insert,update(verified_at) on recovery_handover_resource to %I',principal);
      execute format('grant select,insert,update on recovery_difference_snapshot to %I',principal);
      execute format('grant select,insert on recovery_adopted_field to %I',principal);
      execute format('grant select,insert on recovery_difference_decision to %I',principal);
      execute format('grant select,insert,update on recovery_handover to %I',principal);
      execute format('grant update(id) on nsgfw_instance to %I',principal);
      execute format('grant update(acknowledged_version) on instance_recovery to %I',principal);
      end if;
    end loop;
  end $$`.execute(db);
}
