import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`create table environment_rule_hits (
    environment_id uuid primary key references environment(id) on delete cascade,
    identity text not null,
    window_days integer not null,
    attempted_at timestamptz not null,
    result jsonb not null
  )`.execute(db);
}
