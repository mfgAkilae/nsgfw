import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`alter table bearer_membership add column refresh_until timestamptz`.execute(
    db,
  );
  // Check privileges usable at login, and conflicting privileges on every assumable role.
  await sql`create function audit_bearer_runtime_is_safe(candidate name, serves_api boolean)
    returns boolean language sql stable as $$
    select has_table_privilege(candidate,'bearer_denial','SELECT')
      and has_table_privilege(candidate,'bearer_denial','DELETE')
      and (not serves_api or (
        has_table_privilege(candidate,'bearer_denial','INSERT')
        and has_column_privilege(candidate,'bearer_denial','attempts','UPDATE')
        and has_table_privilege(candidate,'bearer_membership','SELECT')
        and not exists (select from unnest(array['tenant_id','object_id','refresh_until']) c
          where not has_column_privilege(candidate,'bearer_membership',c,'INSERT'))
        and not exists (select from unnest(array['groups','checked_at','refresh_until']) c
          where not has_column_privilege(candidate,'bearer_membership',c,'UPDATE'))
      ))
      and not exists (select from pg_roles r where pg_has_role(candidate,r.oid,'SET') and (
        has_table_privilege(r.oid,'bearer_denial','TRUNCATE,TRIGGER,REFERENCES,MAINTAIN')
        or has_any_column_privilege(r.oid,'bearer_denial','REFERENCES')
        or exists (select from unnest(array['tenant_id','object_id','hour']) c
          where has_column_privilege(r.oid,'bearer_denial',c,'UPDATE'))
        or has_table_privilege(r.oid,'bearer_membership','DELETE,TRUNCATE,TRIGGER,REFERENCES,MAINTAIN')
        or has_any_column_privilege(r.oid,'bearer_membership','REFERENCES')
        or exists (select from unnest(array['tenant_id','object_id']) c
          where has_column_privilege(r.oid,'bearer_membership',c,'UPDATE'))
        or exists (select from unnest(array['groups','checked_at']) c
          where has_column_privilege(r.oid,'bearer_membership',c,'INSERT'))
      ))
    $$`.execute(db);
}
