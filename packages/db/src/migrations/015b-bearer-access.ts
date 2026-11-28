import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`alter table scope_assignment drop constraint scope_assignment_kind_check,
    add check (kind in ('user','group','servicePrincipal'))`.execute(db);
  await sql`create table bearer_membership (
    tenant_id text not null, object_id uuid not null, groups text[], checked_at timestamptz,
    primary key (tenant_id,object_id)
  )`.execute(db);
  await sql`create table bearer_denial (
    hour timestamptz not null, tenant_id text not null, object_id uuid not null,
    attempts bigint not null, primary key(hour,tenant_id,object_id)
  )`.execute(db);
}
