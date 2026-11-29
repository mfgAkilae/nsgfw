import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`alter table change_set_submission add column handover jsonb`.execute(
    db,
  );
  await sql`do $$ declare principal name; begin
    for principal in select grantee from information_schema.column_privileges
      where table_schema=current_schema() and table_name='change_set_submission'
        and column_name='policy_review' and privilege_type='UPDATE'
    loop
      execute format('grant update(handover) on change_set_submission to %I',principal);
    end loop;
  end $$`.execute(db);
}
