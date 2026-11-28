import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`alter table arm_resource_write add column succeeded_at timestamptz`.execute(
    db,
  );
  await sql`alter table arm_deployment add column settle_from timestamptz,
    add column settle_sweep_active boolean not null default false,
    add column write_order_recorded boolean not null default false`.execute(db);
}
