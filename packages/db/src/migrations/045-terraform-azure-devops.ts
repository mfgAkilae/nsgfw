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
  // lease one.
  await sql`create or replace function fence_terraform_dispatch() returns trigger language plpgsql as $$
    begin
      if exists(select from environment where id=new.environment_id and deployment_mode='Terraform'
        and (current_setting('nsgfw.terraform_worker',true) is distinct from '040c'
          or (coalesce(terraform_settings->>'provider','GitHub')<>'GitHub'
            and current_setting('nsgfw.terraform_providers',true) is distinct from '045'))) then
        return null;
      end if;
      return new;
    end $$`.execute(db);
}
