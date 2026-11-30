import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`lock table arm_environment_lease in exclusive mode`.execute(db);
  await sql`create or replace function fence_terraform_dispatch() returns trigger language plpgsql as $$
    begin
      if current_setting('nsgfw.terraform_worker',true) is distinct from '040b'
        and exists(select from environment where id=new.environment_id and deployment_mode='Terraform') then
        return null;
      end if;
      return new;
    end $$`.execute(db);
  await sql`update arm_environment_lease l set expires_at=clock_timestamp()
    from environment e where e.id=l.environment_id and e.deployment_mode='Terraform'
    and l.owner is not null and l.expires_at>clock_timestamp()`.execute(db);
  await sql`alter table version_commit add column terraform_close_only boolean not null default false`.execute(
    db,
  );
  await sql`alter table terraform_stage add column opened_at timestamptz`.execute(
    db,
  );
  await sql`update terraform_stage set opened_at=coalesce(merged_at,statement_timestamp()) where pull is not null`.execute(
    db,
  );
  await sql`do $$ declare principal record; begin
    for principal in select distinct case when a.grantee=0 then 'public'
      else quote_ident(pg_get_userbyid(a.grantee)) end as name
      from pg_class c join pg_attribute col on col.attrelid=c.oid and col.attname='nsg_pattern',
      lateral aclexplode(col.attacl) a where c.oid='environment'::regclass
      and a.grantee<>c.relowner and a.privilege_type='UPDATE'
    loop
      execute format('grant update(terraform_settings,repository_allows_auto_merge,terraform_bootstrapped,terraform_bootstrap_pr) on environment to %s',principal.name);
    end loop;
  end $$`.execute(db);
}
