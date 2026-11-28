import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`create table rule_base_version (number integer primary key check (number >= 0))`.execute(
    db,
  );
  await sql`insert into rule_base_version values (0)`.execute(db);
  // Singleton text ranges let GiST enforce disjoint intervals using built-in
  // operators, without requiring the migrator to install an extension.
  await sql`create type entity_key_range as range (subtype = text, collation = "C")`.execute(
    db,
  );
  await sql`create table rule_base_value (
    kind text not null check (kind in ('rule','placement','address','zone','service','serviceGroup')),
    id text not null,
    first_version integer not null references rule_base_version,
    end_version integer references rule_base_version,
    value jsonb not null,
    primary key (kind,id,first_version),
    check (end_version is null or end_version > first_version),
    check (kind = 'placement' or (value ? 'id' and value->>'id' = id)),
    exclude using gist (
      entity_key_range(kind,kind,'[]') with &&,
      entity_key_range(id,id,'[]') with &&,
      int4range(first_version,end_version,'[)') with &&)
  )`.execute(db);
  await sql`create table change_set (
    id uuid primary key default gen_random_uuid(),
    tenant_id text not null, owner_id text not null,
    base_version integer not null references rule_base_version,
    revision integer not null default 0,
    discarded boolean not null default false,
    foreign key (tenant_id,owner_id) references user_preferences,
    unique (id,tenant_id,owner_id)
  )`.execute(db);
  await sql`create table current_change_set (
    tenant_id text not null, owner_id text not null,
    set_id uuid, token uuid not null default gen_random_uuid(),
    primary key (tenant_id,owner_id),
    foreign key (tenant_id,owner_id) references user_preferences,
    foreign key (set_id,tenant_id,owner_id) references change_set(id,tenant_id,owner_id)
  )`.execute(db);
  await sql`create table rule_operation (
    set_id uuid not null references change_set, revision integer not null,
    rule_id text not null, author_tenant text not null, author_id text not null,
    verb text not null check (verb in ('create','edit')), value jsonb not null,
    previous_id text, next_id text,
    primary key (set_id,revision),
    check (value ? 'id' and value->>'id' = rule_id),
    foreign key (author_tenant,author_id) references user_preferences
  )`.execute(db);
}
