import { sql, type Kysely } from "kysely";
export async function up(db: Kysely<unknown>) {
  await sql`create table zone_import_snapshot (
    set_id uuid not null references change_set, nsg_id text not null,
    snapshot jsonb not null, primary key(set_id,nsg_id),
    check(nsg_id = lower(snapshot->>'id'))
  )`.execute(db);
  await sql`do $$ declare p record; begin
    for p in select distinct a.grantee,a.privilege_type from pg_class c,lateral aclexplode(c.relacl) a
      where c.oid='zone_operation'::regclass and a.grantee<>c.relowner and a.privilege_type in ('SELECT','INSERT')
    loop
      execute format('grant %s on zone_import_snapshot to %s',p.privilege_type,
        case when p.grantee=0 then 'public' else quote_ident(pg_get_userbyid(p.grantee)) end);
    end loop;
  end $$`.execute(db);
  // A preceding worker must leave the job pending for an Import-aware worker.
  await sql`alter table change_set_preview add column read_import_operations boolean not null default false`.execute(
    db,
  );
  await sql`create function require_import_preview() returns trigger language plpgsql as $$
    begin
      if not new.read_import_operations and exists(select from zone_operation o
        where o.set_id=new.set_id and o.revision<=new.revision and o.pins ? 'import')
        then raise exception 'Preview worker skipped NSG Import'; end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger preview_reads_import before insert on change_set_preview
    for each row execute function require_import_preview()`.execute(db);
}
