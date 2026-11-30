import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  // A waiver belongs to the Change set, the assignment and the resource, not to
  // a revision. It covers the deny evaluations of that assignment on that
  // resource and lets the write through while Azure reports exactly these, so
  // it survives a Rebase. Each pre-check records whether they are still reported.
  await sql`create table precheck_waiver (
    set_id uuid not null references change_set(id),
    assignment_id text not null check (assignment_id = lower(assignment_id) and assignment_id <> ''),
    resource_id text not null check (resource_id = lower(resource_id) and resource_id <> ''),
    finding_keys text[] not null check (cardinality(finding_keys) > 0 and array_position(finding_keys, null) is null
      and array_to_string(finding_keys, ' ') ~ '^[0-9a-f]{64}( [0-9a-f]{64})*$'),
    findings jsonb not null check (jsonb_typeof(findings) = 'array'),
    reason text not null check (btrim(reason) <> '' and length(reason) <= 2000),
    granted_by text not null,
    granted_by_name text not null,
    granted_at timestamptz not null default clock_timestamp(),
    applies boolean not null default true,
    checked_at timestamptz not null default clock_timestamp(),
    primary key (set_id, assignment_id, resource_id)
  )`.execute(db);
  // Only the API grants and withdraws a waiver. The worker reads it and records
  // at stage 1 whether it still applies.
  await sql`do $$ declare p record; begin
    for p in select distinct a.grantee,a.privilege_type from pg_class c,lateral aclexplode(c.relacl) a
      where c.oid='change_set_submission'::regclass and a.grantee<>c.relowner and a.privilege_type in ('SELECT','INSERT')
    loop
      execute format('grant %s on precheck_waiver to %s',
        case when p.privilege_type='SELECT' then 'select'
          when p.grantee<>0 and has_table_privilege(p.grantee,'recovery_handover','INSERT') then 'insert,delete,update(applies,checked_at)'
          else 'update(applies,checked_at)' end,
        case when p.grantee=0 then 'public' else quote_ident(pg_get_userbyid(p.grantee)) end);
    end loop;
  end $$`.execute(db);
}
