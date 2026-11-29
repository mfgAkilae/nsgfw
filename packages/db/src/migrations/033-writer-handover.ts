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
        if new.artifact ? 'handoverConfirmationId' then
          raise exception 'Approval requires the current writer handover ID' using errcode='23514';
        end if;

        -- The 032 approver may first invalidate a correctly bound row because
        -- it compares the old artifact shape. Restore only this attempt's row.
        update change_set_approval set invalidated_at=null
        where set_id=new.set_id and scope=new.scope and approver_id=new.approver_id
          and artifact->>'handoverConfirmationId'=confirmation_id
          and invalidated_at is not null and xmin=pg_current_xact_id()::xid;
        perform set_config('nsgfw.skipped_writer_approvals', (
          coalesce(nullif(current_setting('nsgfw.skipped_writer_approvals',true),'')::jsonb, '[]'::jsonb)
          || jsonb_build_array(jsonb_build_array(new.set_id,new.approver_id,new.scope))
        )::text,true);
        return null;
      end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger approval_requires_handover_id before insert on change_set_approval
    for each row execute function require_approval_handover_id()`.execute(db);
  // The compiled 032 handler reports every eligible scope and ignores INSERT's
  // row count. Narrow its terminal audit event before it enters the hash chain.
  await sql`create function reconcile_legacy_review_audit() returns trigger
    language plpgsql set search_path from current as $$
    declare
      scoped text[];
      skipped jsonb;
    begin
      if new.kind <> 'changeSets' or new.result <> 'success' or new."setId" is null then
        return new;
      end if;
      if new.action = 'approve' then
        skipped := nullif(current_setting('nsgfw.skipped_writer_approvals',true),'')::jsonb;
        if skipped is null then return new; end if;
        select array_agg(scope order by position) into scoped
          from unnest(new.scopes) with ordinality as item(scope,position)
          where not (skipped @> jsonb_build_array(jsonb_build_array(new."setId",new."actorId",scope)));
        if scoped is null then
          raise exception 'Approval requires the current writer handover ID' using errcode='23514';
        end if;
      elsif new.action = 'withdraw' then
        select array_agg(distinct scope collate "C" order by scope collate "C") into scoped from change_set_approval
          where set_id=new."setId" and approver_id=new."actorId"
            and invalidated_at is not null and xmin=pg_current_xact_id()::xid;
      end if;
      if scoped is null or scoped = new.scopes then return new; end if;
      new.scopes := scoped;

      -- Match auditHash's v1 JSON tuple. Keep the caller's ID and chain link.
      new.hash := encode(sha256(convert_to('[' || array_to_string(array[
        to_json('nsgfw-audit-v1'::text)::text,
        to_json(new.id::text)::text,
        to_json(to_char(new."timestamp" at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text,
        to_json(new."tenantId")::text,
        to_json(new."actorId")::text,
        to_json(new.actor)::text,
        to_json(new.kind)::text,
        to_json(new.action)::text,
        to_json(new.subject)::text,
        to_json(new.reason)::text,
        to_json(new.ticket)::text,
        to_json(new.result)::text,
        array_to_json(new.scopes)::text,
        to_json(new."setId")::text,
        to_json(new."previousHash")::text
      ],',','null') || ']','UTF8')),'hex');
      return new;
    end $$`.execute(db);
  await sql`create trigger audit_legacy_review_scopes before insert on audit_entry
    for each row execute function reconcile_legacy_review_audit()`.execute(db);
  await sql`do $$ declare principal name; begin
    for principal in select grantee from information_schema.column_privileges
      where table_schema=current_schema() and table_name='change_set_submission'
        and column_name='policy_review' and privilege_type='UPDATE'
    loop
      execute format('grant update(handover) on change_set_submission to %I',principal);
    end loop;
  end $$`.execute(db);
}
