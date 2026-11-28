import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`alter table rebase_conflict drop constraint rebase_conflict_kind_check,
    add check(kind in ('rule','object','zone','position','setting'))`.execute(
    db,
  );
  // A previous publisher rebases Zone edits but ignores instance settings.
  // Require conflict evidence before it advances a competing private draft.
  await sql`create function require_internal_space_rebase() returns trigger language plpgsql as $$
    declare changed integer;
    begin
      if exists(select 1 from internal_space_operation where set_id=new.id) then
        select max(c.number) into changed from version_commit c
          where old.base_version<c.number and c.number<=new.base_version and exists(
            select 1 from internal_space_operation o where o.set_id=c.set_id and o.revision<=c.revision);
        if changed is not null and not exists(select 1 from rebase_conflict f where f.set_id=new.id
          and f.kind='setting' and f.entity_id='internalAddressSpace' and f.theirs_version=changed
          and f.resolved_revision is null) then
          raise exception 'Rebase omitted an Internal address space conflict' using errcode='40001';
        end if;
      end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger rebase_checks_internal_space before update of base_version on change_set
    for each row when (new.base_version>old.base_version) execute function require_internal_space_rebase()`.execute(
    db,
  );
  // Resolving a same-setting Rebase archives its operations just like Zone edits.
  await sql`do $$ declare principal text; begin
    for principal in select case when a.grantee=0 then 'public' else quote_ident(pg_get_userbyid(a.grantee)) end
      from pg_class c, lateral aclexplode(c.relacl) a where c.oid='zone_operation'::regclass
      and a.grantee<>c.relowner and a.privilege_type='DELETE'
    loop execute format('grant delete on internal_space_operation to %s',principal); end loop;
  end $$`.execute(db);
}
