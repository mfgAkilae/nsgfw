import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  // Take the lease lock before changing the write tables. Existing guarded
  // transactions finish first; an in-flight ARM request keeps its durable intent.
  await sql`lock table arm_environment_lease in exclusive mode`.execute(db);
  await sql`create or replace function require_arm_write_order() returns trigger language plpgsql as $$
    begin
      if current_setting('nsgfw.arm_write_order',true)='020' then return new; end if;
      return null;
    end $$`.execute(db);
  // Both an initial claim and a takeover begin with INSERT ... ON CONFLICT.
  // Old workers treat an empty RETURNING result as an unavailable lease.
  await sql`create or replace trigger require_arm_write_order before insert on arm_environment_lease
    for each row execute function require_arm_write_order()`.execute(db);
  await sql`update arm_environment_lease set expires_at=clock_timestamp()
    where owner is not null and expires_at>clock_timestamp()`.execute(db);
  await sql`alter table arm_resource_write add column succeeded_at timestamptz`.execute(
    db,
  );
  await sql`alter table arm_deployment add column settle_from timestamptz,
    add column settle_sweep_active boolean not null default false,
    add column write_order_recorded boolean not null default false`.execute(db);
}
