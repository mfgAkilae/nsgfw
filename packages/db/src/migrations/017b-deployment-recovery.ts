import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`create table arm_environment_lease (
    environment_id uuid primary key references environment on delete cascade,
    owner uuid, expires_at timestamptz not null
  )`.execute(db);
  await sql`alter table arm_resource_write add column recovering boolean not null default false, add column last_error text`.execute(
    db,
  );
  await sql`update arm_resource_write set last_error=error where status in ('failed','uncertain') and error is not null`.execute(
    db,
  );
  await sql`create function retain_arm_write_error() returns trigger language plpgsql as $$
    begin
      if new.status in ('failed','uncertain') and new.error is not null then new.last_error=new.error; end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger retain_write_error before insert or update of status,error on arm_resource_write for each row execute function retain_arm_write_error()`.execute(
    db,
  );
  await sql`do $$ declare p record; begin
    for p in select distinct case when a.grantee=0 then 'public' else quote_ident(pg_get_userbyid(a.grantee)) end principal
      from pg_attribute col,lateral aclexplode(col.attacl) a where col.attrelid='arm_resource_write'::regclass
      and col.attname='error' and a.privilege_type='SELECT'
    loop execute format('grant select(last_error) on arm_resource_write to %s',p.principal); end loop;
  end $$`.execute(db);
  // The API can request a retry, but only a worker can change a write or checkpoint.
  await sql`create table arm_deployment_retry (
    environment_id uuid not null, version integer not null, write_ids text[] not null,
    primary key(environment_id,version),
    foreign key(environment_id,version) references arm_deployment
  )`.execute(db);
  // A pre-017b worker takes an exclusive session lock. After a new process
  // dies that lock alone no longer protects its intent during the lease.
  await sql`do $$ declare p record; begin
    for p in select distinct case when g.grantee=0 then 'public' else quote_ident(pg_get_userbyid(g.grantee)) end principal
      from pg_attribute col, lateral aclexplode(col.attacl) g where col.attrelid='arm_deployment'::regclass
      and col.attname='version' and g.privilege_type='INSERT'
      union select case when g.grantee=0 then 'public' else quote_ident(pg_get_userbyid(g.grantee)) end
      from pg_class c, lateral aclexplode(c.relacl) g where c.oid='arm_deployment'::regclass
      and g.privilege_type='INSERT' and g.grantee<>c.relowner
    loop execute format('grant select, insert on arm_deployment_retry to %s',p.principal); end loop;
    for p in select distinct case when a.grantee=0 then 'public' else quote_ident(pg_get_userbyid(a.grantee)) end principal
      from pg_class c,lateral aclexplode(c.relacl) a where c.oid='arm_resource_write'::regclass
      and a.privilege_type='UPDATE' and a.grantee<>c.relowner
    loop
      execute format('grant select, insert, update on arm_environment_lease to %s',p.principal);
      execute format('grant select, delete on arm_deployment_retry to %s',p.principal);
    end loop;
  end $$`.execute(db);
  await sql`create function fence_arm_lease() returns trigger language plpgsql as $$
    begin
      if exists(select from arm_environment_lease l where l.environment_id=new.environment_id and l.owner is not null and l.expires_at>clock_timestamp()
        and l.owner::text is distinct from current_setting('nsgfw.arm_lease',true))
      then raise exception 'Deployment belongs to a recovery worker'; end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger check_arm_write_lease before update on arm_resource_write for each row execute function fence_arm_lease()`.execute(
    db,
  );
  await sql`create trigger check_arm_job_lease before update on arm_deployment for each row execute function fence_arm_lease()`.execute(
    db,
  );
}
