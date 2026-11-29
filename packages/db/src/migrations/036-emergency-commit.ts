import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`create table emergency_commit (
    version integer primary key references version_commit(number),
    request jsonb not null,
    policy jsonb not null,
    owed jsonb not null,
    decisions jsonb not null default '{}',
    revert_id uuid references change_set(id)
  )`.execute(db);
  await sql`create unique index emergency_revert_source on emergency_commit(revert_id) where revert_id is not null`.execute(
    db,
  );
  await sql`create function refresh_prepared_revert_policy() returns trigger language plpgsql as $$
    begin
      if new.submitted_by='tool:emergency-revert' and new.revision<>old.revision then new.policy_pending=true; end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger refresh_prepared_revert_policy before update of revision on change_set_submission
    for each row execute function refresh_prepared_revert_policy()`.execute(db);
  await sql`do $$ declare p record; begin
    for p in select a.grantee,a.privilege_type from pg_class c,lateral aclexplode(c.relacl) a
      where c.oid='version_commit'::regclass and a.grantee<>c.relowner and a.privilege_type in ('SELECT','INSERT')
    loop
      execute format('grant %s on emergency_commit to %s',
        case when p.privilege_type='SELECT' then 'select' else 'insert,update(decisions,revert_id)' end,
        case when p.grantee=0 then 'public' else quote_ident(pg_get_userbyid(p.grantee)) end);
    end loop;
  end $$`.execute(db);
}
