import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`alter table arm_deployment add column write_order_cycle jsonb`.execute(
    db,
  );
  await sql`alter table arm_resource_write add column legacy_settle jsonb`.execute(
    db,
  );
  // Extend the existing Deployment reader's column grants for the Settle projection.
  await sql`do $$ declare reader record; begin
    for reader in select distinct case when a.grantee=0 then 'public' else quote_ident(pg_get_userbyid(a.grantee)) end principal
      from pg_attribute col,lateral aclexplode(col.attacl) a where col.attrelid='arm_resource_write'::regclass
      and col.attname='confirmed_at' and a.privilege_type='SELECT'
    loop execute format('grant select(succeeded_at,due_at,retry_started_at,legacy_settle) on arm_resource_write to %s',reader.principal); end loop;
  end $$`.execute(db);
  await sql`update arm_deployment set error='Not orderable.'
    where error like 'Not orderable. %'`.execute(db);
  // Older workers can still finish a plan during a rolling upgrade. Their
  // UPDATE ... RETURNING error also supplies the immutable Audit log reason.
  await sql`create or replace function redact_legacy_arm_cycle() returns trigger language plpgsql as $$
    begin
      new.error := 'Not orderable.';
      new.write_order_cycle := null;
      return new;
    end $$`.execute(db);
  await sql`create or replace trigger redact_legacy_arm_cycle before insert or update of error on arm_deployment
    for each row when (new.error like 'Not orderable. %') execute function redact_legacy_arm_cycle()`.execute(
    db,
  );
}
