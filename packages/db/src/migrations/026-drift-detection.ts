import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`create table drift_check (
    environment_id uuid primary key references environment on delete cascade,
    attempted_at timestamptz not null,
    polled_through timestamptz,
    reconciled_through timestamptz,
    unavailable boolean not null
  )`.execute(db);
  await sql`create table resource_drift (
    environment_id uuid not null references environment on delete cascade,
    kind text not null check(kind in ('nsg','subnet')),
    resource_id text not null,
    baseline jsonb not null,
    differences jsonb not null,
    detected_at timestamptz not null,
    checked_at timestamptz not null,
    source text not null check(source in ('poll','reconcile')),
    primary key(environment_id,kind,resource_id)
  )`.execute(db);
}
