import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`create table azure_read_budget(scope text primary key, available_at timestamptz not null)`.execute(
    db,
  );
  await sql`create table network_observation (
    environment_id uuid primary key references environment(id) on delete cascade,
    attempted_at timestamptz not null,
    next_read_at timestamptz not null,
    complete boolean not null,
    observed_at timestamptz, snapshot jsonb,
    check ((observed_at is null) = (snapshot is null)),
    check (not complete or snapshot is not null)
  )`.execute(db);
}
