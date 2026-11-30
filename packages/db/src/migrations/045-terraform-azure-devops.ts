import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  // Azure DevOps names a repository by organization, project and name.
  await sql`drop index terraform_repository_base`.execute(db);
  await sql`create unique index terraform_repository_identity on environment(
    coalesce(terraform_settings->>'provider','GitHub'),
    lower(terraform_settings->>'owner'),
    lower(coalesce(terraform_settings->>'project','')),
    lower(terraform_settings->>'name'),
    (terraform_settings->>'baseBranch')
  ) where deployment_mode='Terraform'`.execute(db);
  // The previous worker keeps GitHub Environments. It would send an Azure
  // DevOps repository to GitHub, so only a worker that routes providers may
  // lease one. Migration 044 still holds back workers without Overwrite stages.
  await sql`create or replace function fence_terraform_dispatch() returns trigger language plpgsql as $$
    begin
      if exists(select from environment where id=new.environment_id and deployment_mode='Terraform'
        and (current_setting('nsgfw.terraform_worker',true) is distinct from '044'
          or (coalesce(terraform_settings->>'provider','GitHub')<>'GitHub'
            and current_setting('nsgfw.terraform_providers',true) is distinct from '045'))) then
        return null;
      end if;
      return new;
    end $$`.execute(db);
  // A previous replica parses every Environment strictly. One Azure DevOps
  // Environment fails its Commits and Rule expiry for the whole tenant, so
  // the migration owner enables onboarding after the last one is drained.
  await sql`alter table instance_commit_policy add column azure_devops_enabled boolean not null default false`.execute(
    db,
  );
  await sql`create function azure_devops_enabled() returns boolean language sql stable security definer as $$
    select coalesce((select azure_devops_enabled from instance_commit_policy where singleton),false)
    $$`.execute(db);
  await sql`create function require_azure_devops_enabled() returns trigger language plpgsql security definer as $$
    begin
      if azure_devops_enabled() or exists(select from environment where id=new.id
        and terraform_settings->>'provider'='AzureDevOps') then
        return new;
      end if;
      raise exception 'Azure DevOps Environments are not enabled';
    end $$`.execute(db);
  for (const name of ["azure_devops_enabled", "require_azure_devops_enabled"])
    await sql`do $$ begin execute format('alter function %I() set search_path to pg_catalog,%I,pg_temp',${sql.lit(name)},current_schema()); end $$`.execute(
      db,
    );
  await sql`create trigger require_azure_devops_enabled before insert or update of terraform_settings on environment
    for each row when (new.terraform_settings->>'provider' is not distinct from 'AzureDevOps')
    execute function require_azure_devops_enabled()`.execute(db);
}
