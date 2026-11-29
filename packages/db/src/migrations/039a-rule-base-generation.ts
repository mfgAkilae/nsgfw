import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`create table rule_base_generation (
    singleton boolean primary key default true check (singleton),
    stamp uuid not null default gen_random_uuid(),
    writer xid8
  )`.execute(db);
  await sql`insert into rule_base_generation default values`.execute(db);
  // Existing provisioning may already have assigned table privileges.
  await sql`do $$ declare principal name; begin
    for principal in select distinct r.rolname from pg_class c,
      lateral aclexplode(c.relacl) g join pg_roles r on r.oid=g.grantee
      where c.oid='rule_base_value'::regclass
        and g.grantee<>c.relowner and g.privilege_type='SELECT'
    loop
      execute format('grant select on rule_base_generation to %I',principal);
    end loop;
  end $$`.execute(db);
  // Writers can change the version intervals but cannot set the cache stamp.
  // Resolve the target in the trigger's own table schema, independent of the caller.
  await sql`create function stamp_rule_base() returns trigger
    language plpgsql security definer set search_path=pg_catalog as $$
    begin
      execute format('update %I.rule_base_generation set stamp=gen_random_uuid(),writer=pg_current_xact_id() where writer is distinct from pg_current_xact_id()',tg_table_schema);
      return null;
    end $$`.execute(db);
  await sql`revoke execute on function stamp_rule_base() from public`.execute(
    db,
  );
  // Publication already holds this lock before it writes the table. For other
  // writers the table lock comes first, so never wait for the advisory lock here.
  // This includes a refill after TRUNCATE has taken AccessExclusiveLock.
  await sql`create function lock_rule_base_publication() returns trigger
    language plpgsql set search_path=pg_catalog as $$
    begin
      if not pg_try_advisory_xact_lock(1314080582,69) then
        raise exception 'Concurrent Rule Base publication requires retrying the transaction'
          using errcode='40001';
      end if;
      return null;
    end $$`.execute(db);
  await sql`create trigger lock_rule_base_publication before insert or update or delete on rule_base_value
    for each statement execute function lock_rule_base_publication()`.execute(
    db,
  );
  await sql`create trigger stamp_rule_base after insert or update or delete or truncate on rule_base_value
    for each statement execute function stamp_rule_base()`.execute(db);
}
