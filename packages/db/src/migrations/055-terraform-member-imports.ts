import { sql, type Kysely } from "kysely";

/**
 * A worker without imports replays a stage without them and ends it with the
 * apply timeout, creates an association Azure already shows, and ends an
 * Overwrite after its import stage. Only a worker that imports may lease a
 * Terraform Environment. The fences of 045, 052 and 054 stay. Tests that run
 * an older migration again restore this fence with it.
 */
export async function fenceTerraformDispatch(db: Kysely<unknown>) {
  await sql`create or replace function fence_terraform_dispatch() returns trigger language plpgsql as $$
    begin
      if exists(select from environment where id=new.environment_id and deployment_mode='Terraform'
        and (current_setting('nsgfw.terraform_worker',true) is distinct from '054'
          or current_setting('nsgfw.terraform_members',true) is distinct from '052'
          or current_setting('nsgfw.terraform_imports',true) is distinct from '055'
          or (coalesce(terraform_settings->>'provider','GitHub')<>'GitHub'
            and current_setting('nsgfw.terraform_providers',true) is distinct from '045'))) then
        return null;
      end if;
      return new;
    end $$`.execute(db);
}

export async function up(db: Kysely<unknown>) {
  await sql`lock table arm_environment_lease in exclusive mode`.execute(db);
  // The associations a stage imports. The observation replays the stage's
  // files from them, so they are stored with the stage.
  await sql`alter table terraform_stage add column member_imports jsonb not null default '[]'::jsonb`.execute(
    db,
  );
  // An Overwrite that imports associations someone attached by hand deletes
  // them in its next stage.
  await sql`alter table terraform_overwrite add column import_position integer`.execute(
    db,
  );
  await sql`do $$ declare principal record; begin
    for principal in select distinct case when a.grantee=0 then 'public'
      else quote_ident(pg_get_userbyid(a.grantee)) end as name
      from pg_class c join pg_attribute col on col.attrelid=c.oid and col.attname='position',
      lateral aclexplode(col.attacl) a where c.oid='terraform_overwrite'::regclass
      and a.grantee<>c.relowner and a.privilege_type='UPDATE'
    loop
      execute format('grant update(import_position) on terraform_overwrite to %s',principal.name);
    end loop;
  end $$`.execute(db);
  await fenceTerraformDispatch(db);
  await sql`update arm_environment_lease l set expires_at=clock_timestamp()
    from environment e where e.id=l.environment_id and e.deployment_mode='Terraform'
    and l.owner is not null and l.expires_at>clock_timestamp()`.execute(db);
}
