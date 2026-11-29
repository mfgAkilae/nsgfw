import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`alter table rule_operation add column placement_folder_lost boolean`.execute(
    db,
  );
  await sql`alter table rebase_conflict drop constraint rebase_conflict_kind_check,
    add check(kind in ('rule','object','zone','position','setting','folder'))`.execute(
    db,
  );
  // A previous publisher skips private Folder Drafts. Keep that publication
  // atomic until a current publisher can advance those Drafts.
  await sql`create or replace function check_publication_rebase() returns trigger language plpgsql as $$
    begin
      if exists(select 1 from rebase_conflict where set_id=new.set_id and resolved_revision is null)
        or exists(select 1 from change_set s where not s.discarded and s.base_version<new.number
          and not exists(select 1 from version_commit c where c.set_id=s.id)) then
        raise exception 'Version requires all conflicts resolved and open Change sets rebased' using errcode='40001';
      end if;
      return null;
    end $$`.execute(db);
  await sql`do $$ declare principal record; begin
    for principal in select distinct case when a.grantee=0 then 'public'
      else quote_ident(pg_get_userbyid(a.grantee)) end as name
      from pg_class c, lateral aclexplode(c.relacl) a
      where c.oid='rule_operation'::regclass and a.grantee<>c.relowner and a.privilege_type='DELETE'
    loop
      execute format('grant insert,delete on folder_operation to %s',principal.name);
    end loop;
  end $$`.execute(db);
}
