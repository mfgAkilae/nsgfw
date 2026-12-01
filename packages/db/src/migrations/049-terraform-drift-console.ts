import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`lock table arm_environment_lease in exclusive mode`.execute(db);
  // The Azure difference an Adopt Change set takes into the Rule base. The
  // Deployment pre-checks accept exactly this difference on its resource
  // while the Change set still holds the adopted Rule and objects (adopted).
  await sql`create table drift_adoption (
    set_id uuid primary key references change_set on delete cascade,
    environment_id uuid not null references environment on delete cascade,
    resource_id text not null,
    difference jsonb not null,
    adopted jsonb not null
  )`.execute(db);
  // What the committer confirmed in the Commit dialog for a touched root
  // module: the reviewed findings whose Drift the apply overwrites.
  await sql`create table terraform_commit_confirmation (
    version integer not null references version_commit,
    environment_id uuid not null references environment on delete cascade,
    root text not null,
    reviewed text not null,
    findings jsonb not null,
    primary key(version,environment_id,root)
  )`.execute(db);
  await sql`alter table recovery_difference_decision add column confirmed boolean not null default false`.execute(
    db,
  );
  // A scheduled Commit, or one queued behind the Re-translation, carries that
  // confirmation; its run fails with the root module it names when it no
  // longer matches the findings.
  await sql`alter table scheduled_commit add column terraform_confirmations jsonb`.execute(
    db,
  );
  await sql`alter table scheduled_commit_notice add column detail text`.execute(
    db,
  );
  // A 045 worker would fail an Adopt Deployment, or one whose committer
  // confirmed the Drift in its root module, on the Drift it accepts.
  await sql`create or replace function fence_terraform_dispatch() returns trigger language plpgsql as $$
    begin
      if exists(select from environment where id=new.environment_id and deployment_mode='Terraform'
        and (current_setting('nsgfw.terraform_worker',true) is distinct from '049'
          or (coalesce(terraform_settings->>'provider','GitHub')<>'GitHub'
            and current_setting('nsgfw.terraform_providers',true) is distinct from '045'))) then
        return null;
      end if;
      return new;
    end $$`.execute(db);
  await sql`update arm_environment_lease l set expires_at=clock_timestamp()
    from environment e where e.id=l.environment_id and e.deployment_mode='Terraform'
    and l.owner is not null and l.expires_at>clock_timestamp()`.execute(db);
  // Grantees with column-level INSERT (pg_attribute.attacl) count too: the
  // README supports column grants on version_commit for split API roles.
  // The migration owner runs the function again after provisioning a custom
  // role, as with grant_commit_schedule_roles().
  await sql`create function grant_terraform_drift_console_roles() returns void
    language plpgsql security invoker set search_path from current as $$ declare principal record; begin
    -- 031 keeps recovery_adopted_field from roles that write ARM resources, so
    -- an Adopt also follows the Overwrite grant, as 044 does.
    for principal in select distinct case when a.grantee=0 then 'public'
      else quote_ident(pg_get_userbyid(a.grantee)) end as name
      from pg_class c, lateral (select * from aclexplode(c.relacl) union all
        select x.* from pg_attribute t, lateral aclexplode(t.attacl) x where t.attrelid=c.oid) a
      where c.oid='recovery_adopted_field'::regclass and a.grantee<>c.relowner and a.privilege_type='INSERT'
      union select case when a.grantee=0 then 'public'
      else quote_ident(pg_get_userbyid(a.grantee)) end
      from pg_class c join pg_attribute col on col.attrelid=c.oid and col.attname='environment_id',
      lateral aclexplode(col.attacl) a where c.oid='drift_overwrite'::regclass
      and a.grantee<>c.relowner and a.privilege_type='INSERT'
    loop
      execute format('grant select, insert on drift_adoption to %s',principal.name);
    end loop;

    -- Confirm turns an earlier Leave as Drift into a confirmation.
    for principal in select distinct case when a.grantee=0 then 'public'
      else quote_ident(pg_get_userbyid(a.grantee)) end as name
      from pg_class c, lateral (select * from aclexplode(c.relacl) union all
        select x.* from pg_attribute t, lateral aclexplode(t.attacl) x where t.attrelid=c.oid) a
      where c.oid='recovery_difference_decision'::regclass and a.grantee<>c.relowner and a.privilege_type='INSERT'
    loop
      execute format('grant update(confirmed) on recovery_difference_decision to %s',principal.name);
    end loop;

    for principal in select distinct case when a.grantee=0 then 'public'
      else quote_ident(pg_get_userbyid(a.grantee)) end as name
      from pg_class c, lateral (select * from aclexplode(c.relacl) union all
        select x.* from pg_attribute t, lateral aclexplode(t.attacl) x where t.attrelid=c.oid) a
      where c.oid='version_commit'::regclass and a.grantee<>c.relowner and a.privilege_type='INSERT'
    loop
      execute format('grant select, insert on terraform_commit_confirmation to %s',principal.name);
      -- The Commit drops an adoption whose Rule the Change set no longer holds.
      execute format('grant select, delete on drift_adoption to %s',principal.name);
    end loop;

    for principal in select distinct case when a.grantee=0 then 'public'
      else quote_ident(pg_get_userbyid(a.grantee)) end as name
      from pg_class c, lateral (select * from aclexplode(c.relacl) union all
        select x.* from pg_attribute t, lateral aclexplode(t.attacl) x where t.attrelid=c.oid) a
      where c.oid='terraform_stage'::regclass and a.grantee<>c.relowner and a.privilege_type='INSERT'
    loop
      execute format('grant select on drift_adoption, terraform_commit_confirmation to %s',principal.name);
    end loop;

    -- A Deployment accepts an adopted difference while its Version holds the
    -- adopted Rule, which ARM workers and stage writers read in its operations.
    for principal in select distinct case when a.grantee=0 then 'public'
      else quote_ident(pg_get_userbyid(a.grantee)) end as name
      from pg_class c, lateral (select * from aclexplode(c.relacl) union all
        select x.* from pg_attribute t, lateral aclexplode(t.attacl) x where t.attrelid=c.oid) a
      where a.grantee<>c.relowner and ((c.oid='terraform_stage'::regclass and a.privilege_type='INSERT')
        or (c.oid='arm_resource_write'::regclass and a.privilege_type='UPDATE'))
    loop
      execute format('grant select on drift_adoption, rule_operation, object_operation to %s',principal.name);
    end loop;

    -- Pre-table-grant installations grant rights on individual columns.
    for principal in select c.relname,cols.dest,a.privilege_type,case when a.grantee=0 then 'public'
        else quote_ident(pg_get_userbyid(a.grantee)) end as name
      from (values ('scheduled_commit','due_at','terraform_confirmations'),
                   ('scheduled_commit_notice','reason','detail'),
                   ('recovery_difference_decision','resource_id','confirmed')) cols(tbl,src,dest)
      join pg_class c on c.oid=to_regclass(cols.tbl)
      join pg_attribute source on source.attrelid=c.oid and source.attname=cols.src
      cross join lateral aclexplode(source.attacl) a
      where a.grantee<>c.relowner and (a.privilege_type in ('SELECT','INSERT')
        or (c.relname='scheduled_commit' and a.privilege_type='UPDATE'))
    loop
      execute format('grant %s(%I) on %I to %s',principal.privilege_type,principal.dest,principal.relname,principal.name);
    end loop;
  end $$`.execute(db);
  await sql`revoke all on function grant_terraform_drift_console_roles() from public`.execute(
    db,
  );
  await sql`select grant_terraform_drift_console_roles()`.execute(db);
}
