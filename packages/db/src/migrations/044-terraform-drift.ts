import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`lock table arm_environment_lease in exclusive mode`.execute(db);
  await sql`create table terraform_contract_check (
    environment_id uuid primary key references environment on delete cascade,
    attempted_at timestamptz not null,
    checked_at timestamptz,
    unavailable boolean not null
  )`.execute(db);
  // One row per Data contract file: what nsgfw last wrote and what the base
  // branch held at the last complete check. Hashes keep the API off the bytes.
  await sql`create table terraform_contract_file (
    environment_id uuid not null references environment on delete cascade,
    path text not null,
    root text not null,
    revision text,
    written text not null,
    written_at timestamptz,
    observed text,
    edit_commit text,
    edit_author text,
    edit_committed_at timestamptz,
    edit_resources jsonb,
    detected_at timestamptz,
    checked_at timestamptz not null,
    primary key(environment_id,path),
    check((detected_at is null) = (edit_resources is null))
  )`.execute(db);
  // The API records the reviewed findings; only the Terraform worker turns a
  // request into a pull request stage and consumes it.
  await sql`create table terraform_overwrite (
    id uuid primary key default gen_random_uuid(),
    environment_id uuid not null references environment,
    version integer not null,
    root text not null,
    path text not null,
    reviewed text not null,
    findings jsonb not null,
    scopes jsonb not null,
    actor_name text not null,
    actor jsonb,
    requested_at timestamptz not null default now(),
    position integer,
    error text,
    consumed boolean not null default false,
    foreign key(environment_id,version) references arm_deployment
  )`.execute(db);
  await sql`create unique index terraform_overwrite_pending on terraform_overwrite(environment_id) where not consumed`.execute(
    db,
  );
  await sql`create unique index terraform_overwrite_stage on terraform_overwrite(environment_id,version,position) where position is not null`.execute(
    db,
  );
  // A 040c worker would run an Overwrite stage through the Deployment
  // pre-check and fail the Version's Deployment on the Drift it restores.
  await sql`create or replace function fence_terraform_dispatch() returns trigger language plpgsql as $$
    begin
      if current_setting('nsgfw.terraform_worker',true) is distinct from '044'
        and exists(select from environment where id=new.environment_id and deployment_mode='Terraform') then
        return null;
      end if;
      return new;
    end $$`.execute(db);
  await sql`update arm_environment_lease l set expires_at=clock_timestamp()
    from environment e where e.id=l.environment_id and e.deployment_mode='Terraform'
    and l.owner is not null and l.expires_at>clock_timestamp()`.execute(db);
  await sql`do $$ declare principal record; begin
    for principal in select distinct case when a.grantee=0 then 'public'
      else quote_ident(pg_get_userbyid(a.grantee)) end as name
      from pg_class c, lateral aclexplode(c.relacl) a where c.oid='resource_drift'::regclass
      and a.grantee<>c.relowner and a.privilege_type='SELECT'
    loop
      execute format('grant select on terraform_contract_check, terraform_contract_file to %s',principal.name);
    end loop;

    for principal in select distinct case when a.grantee=0 then 'public'
      else quote_ident(pg_get_userbyid(a.grantee)) end as name
      from pg_class c, lateral aclexplode(c.relacl) a where c.oid='resource_drift'::regclass
      and a.grantee<>c.relowner and a.privilege_type='DELETE'
    loop
      execute format('grant insert, update, delete on terraform_contract_check, terraform_contract_file to %s',principal.name);
    end loop;

    for principal in select distinct case when a.grantee=0 then 'public'
      else quote_ident(pg_get_userbyid(a.grantee)) end as name
      from pg_class c join pg_attribute col on col.attrelid=c.oid and col.attname='environment_id',
      lateral aclexplode(col.attacl) a where c.oid='drift_overwrite'::regclass
      and a.grantee<>c.relowner and a.privilege_type='INSERT'
    loop
      execute format('grant select, insert(environment_id,version,root,path,reviewed,findings,scopes,actor_name,actor) on terraform_overwrite to %s',principal.name);
    end loop;

    for principal in select distinct case when a.grantee=0 then 'public'
      else quote_ident(pg_get_userbyid(a.grantee)) end as name
      from pg_class c join pg_attribute col on col.attrelid=c.oid and col.attname='consumed',
      lateral aclexplode(col.attacl) a where c.oid='drift_overwrite'::regclass
      and a.grantee<>c.relowner and a.privilege_type='UPDATE'
      union select distinct case when a.grantee=0 then 'public'
      else quote_ident(pg_get_userbyid(a.grantee)) end
      from pg_class c, lateral aclexplode(c.relacl) a where c.oid='terraform_stage'::regclass
      and a.grantee<>c.relowner and a.privilege_type='INSERT'
    loop
      execute format('grant select, update(consumed,position,error) on terraform_overwrite to %s',principal.name);
    end loop;

    -- Deployment readers see the Overwrite pull request beside its stage.
    for principal in select distinct case when a.grantee=0 then 'public'
      else quote_ident(pg_get_userbyid(a.grantee)) end as name
      from pg_class c join pg_attribute col on col.attrelid=c.oid and col.attname='pull',
      lateral aclexplode(col.attacl) a where c.oid='terraform_stage'::regclass
      and a.grantee<>c.relowner and a.privilege_type='SELECT'
    loop
      execute format('grant select on terraform_overwrite, terraform_contract_check, terraform_contract_file to %s',principal.name);
    end loop;
  end $$`.execute(db);
}
