import { sql, type Kysely } from "kysely";

/**
 * A 049 worker would take a pull request that merged in Recovery mode as the
 * stage's result once the mode ends. The 052 fence stays: a worker without
 * Terraform member steps holds every Managed ASG write. Tests that run an
 * older migration again restore this fence with it.
 */
export async function fenceTerraformDispatch(db: Kysely<unknown>) {
  await sql`create or replace function fence_terraform_dispatch() returns trigger language plpgsql as $$
    begin
      if exists(select from environment where id=new.environment_id and deployment_mode='Terraform'
        and (current_setting('nsgfw.terraform_worker',true) is distinct from '054'
          or current_setting('nsgfw.terraform_members',true) is distinct from '052'
          or (coalesce(terraform_settings->>'provider','GitHub')<>'GitHub'
            and current_setting('nsgfw.terraform_providers',true) is distinct from '045'))) then
        return null;
      end if;
      return new;
    end $$`.execute(db);
}

export async function up(db: Kysely<unknown>) {
  await sql`lock table arm_environment_lease in exclusive mode`.execute(db);
  // A stage or Overwrite pull request that was open while Recovery mode
  // lasted. The worker withdraws its auto-merge or auto-complete, and a merge
  // from that mode never counts as the stage's result.
  await sql`create table terraform_recovery_pull (
    environment_id uuid not null,
    version integer not null,
    position integer not null,
    recovery_since timestamptz not null,
    number integer not null,
    withdrawn_at timestamptz,
    attempted_at timestamptz,
    error text,
    primary key(environment_id,version,position),
    foreign key(environment_id,version,position) references terraform_stage on delete cascade
  )`.execute(db);
  await fenceTerraformDispatch(db);
  await sql`update arm_environment_lease l set expires_at=clock_timestamp()
    from environment e where e.id=l.environment_id and e.deployment_mode='Terraform'
    and l.owner is not null and l.expires_at>clock_timestamp()`.execute(db);
  // Grantees with column-level INSERT (pg_attribute.attacl) count too, as in
  // migration 049.
  await sql`do $$ declare principal record; begin
    for principal in select distinct case when a.grantee=0 then 'public'
      else quote_ident(pg_get_userbyid(a.grantee)) end as name
      from pg_class c, lateral (select * from aclexplode(c.relacl) union all
        select x.* from pg_attribute t, lateral aclexplode(t.attacl) x where t.attrelid=c.oid) a
      where c.oid='terraform_stage'::regclass and a.grantee<>c.relowner and a.privilege_type='INSERT'
    loop
      execute format('grant select, insert, update, delete on terraform_recovery_pull to %s',principal.name);
    end loop;

    -- The Recovery view and Health show a pull request that is still armed.
    for principal in select distinct case when a.grantee=0 then 'public'
      else quote_ident(pg_get_userbyid(a.grantee)) end as name
      from pg_class c, lateral (select * from aclexplode(c.relacl) union all
        select x.* from pg_attribute t, lateral aclexplode(t.attacl) x where t.attrelid=c.oid) a
      where c.oid='terraform_stage'::regclass and a.grantee<>c.relowner and a.privilege_type='SELECT'
    loop
      execute format('grant select on terraform_recovery_pull to %s',principal.name);
    end loop;
  end $$`.execute(db);
}
