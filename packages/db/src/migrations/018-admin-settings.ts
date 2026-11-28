import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`create table instance_settings (
    tenant_id text primary key, overrides jsonb not null default '{}', bootstrap_seen boolean not null default false
  )`.execute(db);
  // Sessions disappear at logout. A grant or a successful console sign-in
  // also implies that an administrator already bootstrapped this tenant.
  await sql`insert into instance_settings(tenant_id, bootstrap_seen)
    select tenant_id,true from auth_session where instance_admin
    union select tenant_id,true from scope_assignment
    union select "tenantId",true from audit_entry
      where kind='access' and action='signIn' and result='success'`.execute(db);
  // ARM deployments and the console use the same Environment column.
  await sql`alter table environment add column if not exists flush_connection boolean not null default false`.execute(
    db,
  );
  await sql`alter table environment add column automatic_overwrite boolean not null default false,
    add column drift_poll_minutes integer not null default 5 check (drift_poll_minutes between 1 and 1440),
    add column hits_window_days integer not null default 30 check (hits_window_days between 1 and 730)`.execute(
    db,
  );
  await sql`alter table user_preferences add column setup_hidden boolean not null default false`.execute(
    db,
  );
  // Preserve sign-in for existing non-owner API roles across an upgrade. The
  // migration owner provisions fresh logins after migration as usual.
  await sql`do $$ declare api name; begin
    for api in select distinct r.rolname from pg_class c,
      lateral aclexplode(c.relacl) a join pg_roles r on r.oid=a.grantee
      where c.oid='auth_session'::regclass and a.grantee<>c.relowner and a.privilege_type='INSERT'
    loop
      execute format('grant select, insert(tenant_id,bootstrap_seen), update(bootstrap_seen) on instance_settings to %I',api);
      execute format('grant update(setup_hidden) on user_preferences to %I',api);
      if has_column_privilege(api,'instance_commit_policy','approval_level','UPDATE') then
        execute format('grant insert(overrides),update(overrides) on instance_settings to %I',api);
      end if;
      if has_table_privilege(api,'instance_approval_event','INSERT') then
        execute format('grant select on instance_approval_event to %I',api);
      end if;
      if has_table_privilege(api,'environment','INSERT')
        or has_column_privilege(api,'environment','flush_connection','UPDATE') then
        execute format('grant select on environment,environment_member,permission_check to %I',api);
        execute format('grant update(nsg_pattern,resource_group_pattern,drift_poll_minutes,flush_connection,automatic_overwrite,hits_window_days,revision) on environment to %I',api);
      end if;
    end loop;
    -- Migration 015 also supports a dedicated non-owner expiry publisher without API grants.
    for api in select distinct r.rolname from pg_class c,
      lateral aclexplode(c.relacl) a join pg_roles r on r.oid=a.grantee
      where c.oid='rule_expiry_action'::regclass and a.grantee<>c.relowner and a.privilege_type='INSERT'
    loop
      execute format('grant select(tenant_id,overrides) on instance_settings to %I',api);
      execute format('grant select(tenant_id,id,name,scope,deployment_mode,nsg_pattern,resource_group_pattern,drift_poll_minutes,flush_connection,automatic_overwrite,hits_window_days) on environment to %I',api);
    end loop;
  end $$`.execute(db);
}
