import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`create table drift_check (
    environment_id uuid primary key references environment on delete cascade,
    attempted_at timestamptz not null,
    polled_through timestamptz,
    reconciled_through timestamptz,
    unavailable boolean not null
  )`.execute(db);
  await sql`create table resource_drift (
    environment_id uuid not null references environment on delete cascade,
    kind text not null check(kind in ('nsg','subnet')),
    resource_id text not null,
    baseline jsonb not null,
    differences jsonb not null,
    detected_at timestamptz not null,
    checked_at timestamptz not null,
    source text not null check(source in ('poll','reconcile')),
    primary key(environment_id,kind,resource_id)
  )`.execute(db);
  // The existing deployment readers may read Drift. Only roles already
  // authorized to record an ARM write outcome may update its observations.
  await sql`do $$ declare p record; begin
    for p in select distinct a.grantee from pg_class c,lateral aclexplode(c.relacl) a
      where c.oid='deployed_state'::regclass and a.privilege_type='SELECT' and a.grantee<>c.relowner
    loop
      if p.grantee=0 then
        grant select on drift_check,resource_drift to public;
      else
        execute format('grant select on drift_check,resource_drift to %I',pg_get_userbyid(p.grantee));
        if has_column_privilege(p.grantee,'arm_resource_write','confirmed_at','UPDATE') then
          execute format('grant insert,update on drift_check to %I',pg_get_userbyid(p.grantee));
          execute format('grant insert,update,delete on resource_drift to %I',pg_get_userbyid(p.grantee));
        end if;
      end if;
    end loop;
  end $$`.execute(db);
}
