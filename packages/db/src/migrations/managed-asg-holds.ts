import { sql, type Kysely } from "kysely";

export async function installManagedAsgHolds(db: Kysely<unknown>) {
  await sql`create table managed_asg_hold (
    id text not null, first_version integer not null references rule_base_version,
    end_version integer references rule_base_version, value jsonb not null,
    primary key(id,first_version), check(end_version is null or end_version>first_version),
    exclude using gist (entity_key_range(id,id,'[]') with &&,int4range(first_version,end_version,'[)') with &&)
  )`.execute(db);
  await sql`create index managed_asg_hold_open on managed_asg_hold(id) where end_version is null`.execute(
    db,
  );
  await sql`insert into managed_asg_hold(id,first_version,end_version,value)
    select id,first_version,end_version,value from version_fact where kind='managedAsgHold'`.execute(
    db,
  );
  await sql`delete from version_fact where kind='managedAsgHold'`.execute(db);
  await sql`alter table version_fact add check(kind<>'managedAsgHold')`.execute(
    db,
  );

  // The hold combines Address pins and Version Facts. Recheck both source
  // relations for the invoker, including privilege changes after migration.
  await sql`create function may_read_managed_asg_holds() returns boolean language sql stable as $$
    select current_setting('nsgfw.managed_asg_reader',true) is not distinct from '039c'
      and not pg_catalog.row_security_active('rule_base_value'::regclass)
      and not pg_catalog.row_security_active('version_fact'::regclass)
      and pg_catalog.has_table_privilege('managed_asg_hold','SELECT')
      and pg_catalog.has_column_privilege('rule_base_value','managed_asg','SELECT')
      and not exists(select from unnest(array['kind','id','value','first_version','end_version']) col
        where not pg_catalog.has_column_privilege('rule_base_value',col,'SELECT')
           or not pg_catalog.has_column_privilege('version_fact',col,'SELECT'))
    $$`.execute(db);
  await sql`do $$ begin execute format('alter function may_read_managed_asg_holds() set search_path to pg_catalog,%I,pg_temp',current_schema()); end $$`.execute(
    db,
  );
  await sql`alter table managed_asg_hold enable row level security`.execute(db);
  // Completion only needs a yes/no fence, even for a worker whose pin privileges changed.
  await sql`create function managed_asg_members_held(env uuid) returns boolean language plpgsql stable as $$
    begin
      if not may_read_managed_asg_holds() then return managed_asg_overwrite_held(env); end if;
      return exists(select from managed_asg_hold where id=env::text and end_version is null and jsonb_array_length(value->'members')>0);
    end
    $$`.execute(db);
  await sql`do $$ begin execute format('alter function managed_asg_members_held(uuid) set search_path to pg_catalog,%I,pg_temp',current_schema()); end $$`.execute(
    db,
  );
  await sql`create policy hold_pin_access on managed_asg_hold as restrictive using (may_read_managed_asg_holds())`.execute(
    db,
  );
  await sql`create policy hold_reader on managed_asg_hold for select using(true)`.execute(
    db,
  );
  await sql`create policy hold_publication on managed_asg_hold for insert with check(
    pg_catalog.has_column_privilege('version_fact','kind','INSERT') and pg_catalog.has_column_privilege('version_fact','id','INSERT')
    and pg_catalog.has_column_privilege('version_fact','first_version','INSERT') and pg_catalog.has_column_privilege('version_fact','value','INSERT'))`.execute(
    db,
  );
  await sql`create policy close_hold on managed_asg_hold for update using(pg_catalog.has_column_privilege('version_fact','end_version','UPDATE'))`.execute(
    db,
  );
  // Preserve table and column grants from genuine 039b provisioning. The
  // policies above also apply when a Role inherits privileges from groups.
  await sql`do $$ declare entry record; principal text; begin
    for entry in select distinct a.grantee,a.privilege_type from pg_class c
      join pg_attribute col on col.attrelid=c.oid and col.attname in ('value','end_version')
      cross join lateral (select grantee,privilege_type from aclexplode(c.relacl)
        union all select grantee,privilege_type from aclexplode(col.attacl)) a
      where c.oid='version_fact'::regclass and a.grantee<>c.relowner
        and ((col.attname='value' and a.privilege_type in ('SELECT','INSERT')) or (col.attname='end_version' and a.privilege_type='UPDATE'))
    loop
      principal := case when entry.grantee=0 then 'public' else quote_ident(pg_get_userbyid(entry.grantee)) end;
      execute format('grant %s on managed_asg_hold to %s',
        case entry.privilege_type when 'UPDATE' then 'UPDATE(end_version)'
          when 'INSERT' then 'INSERT(id,first_version,value)' else 'SELECT' end, principal);
    end loop; end $$`.execute(db);
}
