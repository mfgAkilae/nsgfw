import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`alter table arm_deployment add column precheck_due_at timestamptz`.execute(
    db,
  );
  await sql`alter table arm_resource_write add column precheck_denied boolean not null default false`.execute(
    db,
  );
  await sql`alter table arm_write_budget
    add column environment_id uuid, add column version integer, add column write_id text,
    add column reserved_at timestamptz, add column closed_at timestamptz,
    add column cooldown_until timestamptz`.execute(db);
  await sql`create index arm_active_regional_writes on arm_resource_write(lower(split_part(resource_id,'/',3)))
    where status in ('inflight','uncertain')`.execute(db);
}
