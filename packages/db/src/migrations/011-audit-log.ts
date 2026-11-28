import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`create table audit_entry (
    id bigint primary key check (id > 0), "timestamp" timestamptz not null,
    "tenantId" text not null, "actorId" text not null, actor text not null,
    kind text not null, action text not null, subject text not null, reason text not null,
    ticket text, "setId" uuid, result text not null, scopes text[] not null check (cardinality(scopes) > 0),
    "previousHash" text unique, hash text not null unique check (hash ~ '^[0-9a-f]{64}$'),
    check ((id = 1) = ("previousHash" is null)),
    foreign key ("previousHash") references audit_entry(hash)
  )`.execute(db);
  await sql`create index audit_tenant_id on audit_entry ("tenantId", id desc)`.execute(
    db,
  );
  await sql`create index audit_set on audit_entry ("setId") where "setId" is not null`.execute(
    db,
  );
  // A second guard against accidental over-granting, including TRUNCATE.
  await sql`create function refuse_audit_changes() returns trigger language plpgsql as $$
    begin raise exception 'Audit entries are append-only'; end $$`.execute(db);
  await sql`create trigger immutable_audit before update or delete or truncate on audit_entry
    for each statement execute function refuse_audit_changes()`.execute(db);
  await sql`create table audit_stdout (singleton boolean primary key default true check(singleton),
    delivered bigint not null default 0 check(delivered >= 0))`.execute(db);
  await sql`insert into audit_stdout default values`.execute(db);
}
