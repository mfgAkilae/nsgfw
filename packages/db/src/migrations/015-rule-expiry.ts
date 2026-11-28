import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`create table rule_expiry_notice (
    tenant_id text not null, rule_id text not null, expiry_date date not null,
    kind text not null check(kind in ('upcoming','held')),
    reason text,
    audience text not null check(audience in ('user','group','zoneEditors','instanceAdmins')),
    recipient_id text not null, recorded_at timestamptz not null default now(),
    primary key(tenant_id,rule_id,expiry_date,kind,audience,recipient_id)
  )`.execute(db);
  await sql`create table rule_expiry_action (
    tenant_id text not null, rule_id text not null, rule_version integer not null,
    set_id uuid not null unique references change_set,
    primary key(tenant_id,rule_id,rule_version)
  )`.execute(db);
  await sql`create index expiring_enabled_rules on rule_base_value ((value->>'expiryDate'))
    where kind='rule' and end_version is null and value->>'enabled'='true' and value ? 'expiryDate'`.execute(
    db,
  );
}
