import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  // API may submit a resolution, but only the Deployment worker can turn it
  // into an ARM write or mark it consumed.
  await sql`create table drift_overwrite (
    id uuid primary key default gen_random_uuid(),
    environment_id uuid not null references environment,
    version integer not null,
    resource_id text not null, baseline jsonb not null, differences jsonb not null,
    scopes jsonb not null, actor_name text not null, actor jsonb, recovery_confirmed boolean not null default false, automatic boolean not null, requested_at timestamptz not null default now(),
    replaces uuid unique references drift_overwrite(id),
    consumed boolean not null default false
  )`.execute(db);
  await sql`create unique index drift_overwrite_pending on drift_overwrite(environment_id,resource_id,automatic) where not consumed`.execute(
    db,
  );
}
