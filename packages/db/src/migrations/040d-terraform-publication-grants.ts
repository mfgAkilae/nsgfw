import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  // Table-level INSERT already covers the new column. Carry forward the
  // historical column grant used by publishers to record the engine version.
  await sql`do $$ declare principal record; begin
    for principal in select distinct a.grantee
      from pg_attribute col
      join pg_class c on c.oid=col.attrelid
      cross join lateral aclexplode(col.attacl) a
      where c.oid='version_commit'::regclass and col.attname='engine_version'
        and a.privilege_type='INSERT' and a.grantee<>c.relowner
    loop
      execute format('grant insert(terraform_close_only) on version_commit to %s',
        case when principal.grantee=0 then 'public' else quote_ident(pg_get_userbyid(principal.grantee)) end);
    end loop;
  end $$`.execute(db);
}
