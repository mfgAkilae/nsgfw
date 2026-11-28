import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  // Upgrade the existing Version publishers. The API only reads the stored
  // plan and progress; the worker retains control over intents and results.
  await sql`do $$ declare principal record; begin
    for principal in select distinct case when a.grantee=0 then 'public' else quote_ident(pg_get_userbyid(a.grantee)) end as name
      from pg_class c,lateral aclexplode(c.relacl) a where c.oid='version_commit'::regclass
        and a.privilege_type='INSERT' and a.grantee<>c.relowner
    loop
      execute format('grant select(environment_id,version,id,position,resource_id,kind,status,error,attempts,confirmed_at,dependencies,scopes)
        on arm_resource_write to %s',principal.name);
    end loop;
  end $$`.execute(db);
}
