import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`create table login_attempt (
    browser_hash text primary key,
    state_hash text not null,
    nonce text not null,
    code_verifier text not null,
    expires_at timestamptz not null default (now() + interval '10 minutes')
  )`.execute(db);
  await sql`create index login_attempt_expiry on login_attempt (expires_at)`.execute(
    db,
  );

  await sql`create table user_preferences (
    tenant_id text not null,
    object_id text not null,
    language text not null default 'en' check (language in ('en', 'de')),
    theme text not null default 'light' check (theme in ('light', 'dark')),
    primary key (tenant_id, object_id)
  )`.execute(db);

  await sql`create table auth_session (
    session_hash text primary key,
    tenant_id text not null,
    object_id text not null,
    display_name text not null,
    instance_admin boolean not null,
    expires_at timestamptz not null default (now() + interval '8 hours'),
    idle_until timestamptz not null default (now() + interval '60 minutes'),
    foreign key (tenant_id, object_id) references user_preferences (tenant_id, object_id)
  )`.execute(db);
  await sql`create index auth_session_expiry on auth_session (least(expires_at, idle_until))`.execute(
    db,
  );
}
