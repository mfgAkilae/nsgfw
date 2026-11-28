import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`create table audit_verification (
    singleton boolean primary key default true check(singleton),
    request_id uuid, checked_at timestamptz, through_id bigint not null default 0,
    checked bigint not null default 0, broken_id bigint, recovery_id bigint,
    anchor_id bigint not null default 0, anchor_hash text
  )`.execute(db);
  await sql`insert into audit_verification default values`.execute(db);
}
