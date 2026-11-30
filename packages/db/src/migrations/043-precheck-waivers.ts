import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  // A waiver belongs to the Change set and its finding, not to a revision,
  // so it survives a Rebase while the finding keeps its key.
  await sql`create table precheck_waiver (
    set_id uuid not null references change_set(id),
    finding_key text not null check (finding_key ~ '^[0-9a-f]{64}$'),
    resource_id text not null,
    finding jsonb not null,
    reason text not null check (btrim(reason) <> '' and length(reason) <= 2000),
    granted_by text not null,
    granted_by_name text not null,
    granted_at timestamptz not null default clock_timestamp(),
    primary key (set_id, finding_key)
  )`.execute(db);
  await sql`do $$ declare p record; begin
    for p in select distinct a.grantee,a.privilege_type from pg_class c,lateral aclexplode(c.relacl) a
      where c.oid='change_set_submission'::regclass and a.grantee<>c.relowner and a.privilege_type in ('SELECT','INSERT')
    loop
      execute format('grant %s on precheck_waiver to %s',
        case when p.privilege_type='SELECT' then 'select' else 'insert,delete' end,
        case when p.grantee=0 then 'public' else quote_ident(pg_get_userbyid(p.grantee)) end);
    end loop;
  end $$`.execute(db);
}
