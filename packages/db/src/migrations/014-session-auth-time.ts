import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`alter table auth_session add column auth_time timestamptz`.execute(
    db,
  );
  await sql`alter table login_attempt add column assignment_intent jsonb`.execute(
    db,
  );
}
