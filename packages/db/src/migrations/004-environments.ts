import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`create table environment (
    id uuid primary key, tenant_id text not null, name text not null,
    scope jsonb not null, deployment_mode text not null check (deployment_mode = 'ARM'),
    nsg_pattern text not null, resource_group_pattern text not null,
    checked_at timestamptz not null, next_check_at timestamptz not null,
    inventory text not null check (inventory in ('verified','unreadable','overlap')),
    revision integer not null default 1
  )`.execute(db);
  await sql`create table environment_member (
    resource text primary key check (resource = lower(resource)),
    environment_id uuid not null references environment(id)
  )`.execute(db);
  await sql`create index environment_members_by_owner on environment_member(environment_id)`.execute(
    db,
  );
  await sql`create table permission_check (
    environment_id uuid not null references environment(id), scope text not null,
    role text not null check (role in ('Reader','Writer')),
    missing text[] not null, unverified text[] not null,
    primary key (environment_id, scope, role)
  )`.execute(db);
}
