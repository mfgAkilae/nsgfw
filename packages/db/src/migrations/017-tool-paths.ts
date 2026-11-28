import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`create table admin_tool_paths (
    tenant_id text primary key, revision integer not null check(revision > 0),
    additions jsonb not null check(jsonb_typeof(additions)='array')
  )`.execute(db);
  // Pre-upgrade Versions remain readable. Both old manual writers and old expiry
  // workers omit this receipt, so PostgreSQL rolls back their entire publication.
  await sql`alter table version_commit add column tool_path_review jsonb,
    add constraint version_requires_tool_path_review check (
      tool_path_review is not null and coalesce(tool_path_review->>'reviewKey', '') ~ '^[0-9a-f]{64}$'
    ) not valid`.execute(db);
}
