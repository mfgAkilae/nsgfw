import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`alter table change_set add column retranslation_engine text check (retranslation_engine is null or owner_id='tool:retranslation')`.execute(
    db,
  );
  await sql`create index change_set_retranslation on change_set(tenant_id) where retranslation_engine is not null and not discarded`.execute(
    db,
  );
  await sql`alter table version_commit add column translation_pending boolean not null default false`.execute(
    db,
  );
  await sql`alter table scheduled_commit add column after_retranslation boolean not null default false`.execute(
    db,
  );
  // Pre-table-grant installations can grant rights on individual columns.
  // Keep the owner-operated role installer and the in-place upgrade identical.
  await sql`create function grant_retranslation_runtime() returns void language plpgsql as $$
    declare p record;
    begin
      for p in select c.relname,cols.dest,a.privilege_type,a.grantee
        from (values ('change_set','owner_id','retranslation_engine'),
                     ('version_commit','engine_version','translation_pending'),
                     ('scheduled_commit','due_at','after_retranslation')) cols(tbl,src,dest)
        join pg_class c on c.oid=to_regclass(cols.tbl)
        join pg_attribute source on source.attrelid=c.oid and source.attname=cols.src
        cross join lateral aclexplode(source.attacl) a
        where a.grantee<>c.relowner and (a.privilege_type in ('SELECT','INSERT')
          or (c.relname='scheduled_commit' and a.privilege_type='UPDATE'))
      loop
        execute format('grant %s(%I) on %I to %s',p.privilege_type,p.dest,p.relname,
          case when p.grantee=0 then 'public' else quote_ident(pg_get_userbyid(p.grantee)) end);
      end loop;
    end $$`.execute(db);
  await sql`revoke all on function grant_retranslation_runtime() from public`.execute(
    db,
  );
  await sql`select grant_retranslation_runtime()`.execute(db);
  await sql`create function guard_retranslation_publication() returns trigger language plpgsql as $$
    begin
      if current_setting('nsgfw.retranslation_publication',true) is distinct from new.set_id::text and
        (exists(select from change_set s where s.retranslation_engine is not null and not s.discarded
          and not exists(select from version_commit c where c.set_id=s.id))
        or exists(select from version_commit c where c.number=(select base_version from change_set where id=new.set_id) and
          (c.translation_pending or c.engine_version<>new.engine_version))) then
        raise exception 'Engine transition requires a Re-translation aware publisher';
      end if;
      return new;
    end $$`.execute(db);
  await sql`create constraint trigger version_validates_retranslation after insert on version_commit deferrable initially deferred for each row execute function guard_retranslation_publication()`.execute(
    db,
  );
  await sql`create function require_engine_review_preview() returns trigger language plpgsql as $$
    begin
      if exists(select from change_set s join change_set t on t.tenant_id=s.tenant_id where s.id=new.set_id and
        t.retranslation_engine is not null and not t.discarded and not exists(select from version_commit c where c.set_id=t.id)
        and (new.summary->>'reviewEngine') is distinct from t.retranslation_engine)
        then raise exception 'Preview requires the engine that prepared the Re-translation'; end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger require_engine_review_preview before insert on change_set_preview for each row execute function require_engine_review_preview()`.execute(
    db,
  );
  // A replica from before 038 can still receive a Reject request during rollout.
  await sql`create function retain_retranslation_submission() returns trigger language plpgsql as $$
    begin
      if old.submitted_by='tool:retranslation' and exists(select from change_set where id=old.set_id and retranslation_engine is not null and not discarded)
        then raise exception 'A Re-translation cannot be rejected'; end if;
      return old;
    end $$`.execute(db);
  await sql`create trigger retain_retranslation_submission before delete on change_set_submission for each row execute function retain_retranslation_submission()`.execute(
    db,
  );
  await sql`create function refresh_retranslation_policy() returns trigger language plpgsql as $$
    begin
      if new.submitted_by='tool:retranslation' and new.revision<>old.revision then new.policy_pending=true; end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger refresh_retranslation_policy before update of revision on change_set_submission for each row execute function refresh_retranslation_policy()`.execute(
    db,
  );
  // Historical Preview workers have column-level grants. The fences need
  // only the existence of an open proposal and never return its contents.
  await sql`do $$ declare guard text; begin
    foreach guard in array array['guard_retranslation_publication','require_engine_review_preview','retain_retranslation_submission']
    loop
      execute format('alter function %I() set search_path to pg_catalog, %I, pg_temp',guard,current_schema());
      execute format('alter function %I() security definer',guard);
      execute format('revoke all on function %I() from public',guard);
    end loop;
  end $$`.execute(db);
}
