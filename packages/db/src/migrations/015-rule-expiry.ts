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
  // A pending proposal is pinned to the source Rule interval and has no private workspace.
  // Keep its original operation available to claim, including when a 014 binary publishes.
  // Once claimed, the regular publisher rebases it and records whole-Rule conflicts.
  await sql`create function advance_unclaimed_expiry_proposals() returns trigger language plpgsql as $$
    begin
      update change_set s set base_version=new.number, revision=s.revision+1
      where s.owner_id='tool:rule-expiry' and not s.discarded and s.base_version<new.number
        and not exists(select from version_commit c where c.set_id=s.id)
        and exists(select from rule_operation o where o.set_id=s.id and o.revision=1 and o.value->>'action'='deny');
      return null;
    end $$`.execute(db);
  await sql`create trigger advance_unclaimed_expiry_proposals after insert on version_commit
    for each row execute function advance_unclaimed_expiry_proposals()`.execute(
    db,
  );
  // Closing the source Rule interval invalidates its pending proposal immediately.
  // A claimed set belongs to its editor and follows the regular conflict workflow.
  await sql`create function retire_expiry_proposals() returns trigger language plpgsql as $$
    begin
      update change_set s set discarded=true
      where s.owner_id='tool:rule-expiry' and not s.discarded
        and not exists(select from version_commit c where c.set_id=s.id)
        and exists(select from rule_operation o where o.set_id=s.id and o.revision=1 and o.rule_id=old.id and o.value->>'action'='deny');
      return null;
    end $$`.execute(db);
  await sql`create trigger retire_expiry_proposals after update of end_version on rule_base_value
    for each row when (old.kind='rule' and old.end_version is null and new.end_version is not null and old.value->>'action'='deny' and old.value ? 'expiryDate')
    execute function retire_expiry_proposals()`.execute(db);
}
