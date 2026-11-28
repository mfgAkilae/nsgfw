import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`create table object_operation (
    set_id uuid not null, revision integer not null,
    object_id text not null, author_tenant text not null, author_id text not null,
    kind text not null check (kind in ('addresses','services','serviceGroups')),
    verb text not null check (verb in ('create','edit','delete')),
    value jsonb,
    primary key (set_id, revision),
    check ((verb = 'delete' and value is null) or
      (verb <> 'delete' and value is not null and value ? 'id' and value->>'id' = object_id)),
    foreign key (set_id,author_tenant,author_id) references change_set(id,tenant_id,owner_id)
  )`.execute(db);
  await sql`create table service_tag_catalog (
    region text primary key, refreshed_at timestamptz not null, names text[] not null, tags jsonb not null
  )`.execute(db);
}
