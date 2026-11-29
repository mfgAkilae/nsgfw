import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`alter table change_set_submission add column handover jsonb`.execute(
    db,
  );
  await sql`create function require_reviewed_writer_handover() returns trigger
    language plpgsql set search_path from current as $$
    begin
      if exists (
        select from (
          select distinct on (zone_id) verb from zone_operation
          where set_id=new.set_id and revision<=new.revision and verb in ('onboard','remove')
          order by zone_id,revision desc
        ) operation where verb='onboard'
      ) and current_setting('nsgfw.reviewed_writer_handover',true) is distinct from
          concat(new.set_id, ':', new.revision, ':', (
            select handover->>'id' from change_set_submission
            where set_id=new.set_id and revision=new.revision and not policy_pending
          )) then
        raise exception 'Onboarding requires a writer handover aware publisher' using errcode='23514';
      end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger version_requires_reviewed_writer_handover before insert on version_commit
    for each row execute function require_reviewed_writer_handover()`.execute(
    db,
  );
  await sql`create function require_approval_handover_id() returns trigger
    language plpgsql set search_path from current as $$
    declare confirmation_id text;
    begin
      select handover->>'id' into confirmation_id from change_set_submission
      where set_id=new.set_id and revision=new.revision and not policy_pending
        and (handover->'evidence') @> jsonb_build_array(jsonb_build_object('zoneId', substring(new.scope from 6)))
        and new.scope like 'zone:%';
      if confirmation_id is not null and (new.artifact->>'handoverConfirmationId') is distinct from confirmation_id then
        raise exception 'Approval requires the current writer handover ID' using errcode='23514';
      end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger approval_requires_handover_id before insert on change_set_approval
    for each row execute function require_approval_handover_id()`.execute(db);
  await sql`do $$ declare principal name; begin
    for principal in select grantee from information_schema.column_privileges
      where table_schema=current_schema() and table_name='change_set_submission'
        and column_name='policy_review' and privilege_type='UPDATE'
    loop
      execute format('grant update(handover) on change_set_submission to %I',principal);
    end loop;
  end $$`.execute(db);
}
