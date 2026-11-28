import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  // Workers from 020 can enforce Crossing waits but cannot enforce Stage 2.
  // Drain their checkpoints and let capable lease holders reconcile their intents.
  await sql`lock table arm_environment_lease in exclusive mode`.execute(db);
  await sql`create function require_regional_arm_worker() returns trigger language plpgsql as $$
    begin
      if current_setting('nsgfw.arm_regional_worker',true)='022a' then return new; end if;
      return null;
    end $$`.execute(db);
  await sql`create trigger require_regional_arm_worker before insert on arm_environment_lease
    for each row execute function require_regional_arm_worker()`.execute(db);
  await sql`update arm_environment_lease set expires_at=clock_timestamp() where owner is not null and expires_at>clock_timestamp()`.execute(
    db,
  );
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
