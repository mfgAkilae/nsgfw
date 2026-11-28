import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`create unlogged table zone_flow_cache (
    cache_key text primary key, expires_at timestamptz not null, result jsonb not null
  )`.execute(db);
  await sql`create index zone_flow_cache_expiry on zone_flow_cache(expires_at)`.execute(
    db,
  );
}
