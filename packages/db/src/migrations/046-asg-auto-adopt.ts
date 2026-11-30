import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  // A previous replica parses every Object strictly and cannot read one that
  // adopts member changes. The migration owner enables the switch, and with
  // it adoption in place, after the last previous replica has drained.
  await sql`alter table instance_commit_policy add column asg_auto_adopt_enabled boolean not null default false`.execute(
    db,
  );
  await sql`create function asg_auto_adopt_enabled() returns boolean language sql stable security definer as $$
    select coalesce((select asg_auto_adopt_enabled from instance_commit_policy where singleton),false)
    $$`.execute(db);
  await sql`do $$ begin
    execute format('alter function asg_auto_adopt_enabled() set search_path to pg_catalog,%I,pg_temp',current_schema());
  end $$`.execute(db);
  await sql`alter table change_set_preview add column read_asg_auto_adopt boolean not null default false`.execute(
    db,
  );
  // The Adopt that goes ahead of a stalled automatic one. A previous
  // publisher only knows current_adopt and leaves this one unpublished.
  await sql`alter table inventory_poll add column fallback_adopt uuid references change_set(id) on delete set null`.execute(
    db,
  );
  // Since when the Environment has had an automatic Adopt open, across newer
  // observations that replace it, and the one that alerted after an hour.
  await sql`alter table inventory_poll add column automatic_since timestamptz,
    add column stalled_adopt uuid references change_set(id) on delete set null`.execute(
    db,
  );
  // Also preserve column-scoped INSERT for existing Preview writers.
  await sql`do $$ declare principal record; begin
    for principal in select distinct a.grantee from pg_attribute c, lateral aclexplode(c.attacl) a
      where c.attrelid='change_set_preview'::regclass and c.attname='read_managed_asgs' and a.privilege_type='INSERT'
    loop
      execute format('grant insert(read_asg_auto_adopt) on change_set_preview to %s',
        case when principal.grantee=0 then 'public' else quote_ident(pg_get_userbyid(principal.grantee)) end);
    end loop;
  end $$`.execute(db);
  // An older reader applies a member fact as a subnet and rejects the switch
  // for automatic adoption, so it neither previews nor publishes either.
  await sql`create function require_asg_auto_adopt_reader() returns trigger language plpgsql security definer set row_security=off as $$
    begin
      if exists(select from change_set s where s.id=new.set_id and (
        s.inventory_adopt @> '{"automatic":true}'::jsonb
        or s.inventory_adopt @> '{"facts":[{"kind":"member"}]}'::jsonb
        or exists(select from (select distinct on (object_id) value from object_operation
          where set_id=s.id and kind='addresses' and revision<=new.revision order by object_id,revision desc) latest
          where latest.value ? 'adoptMemberChanges' or jsonb_path_exists(latest.value,'$.workloads[*].adoptedInPlace'))
        or exists(select from rule_base_value v where v.kind in ('address','managedAddress')
          and (coalesce(v.managed_asg,v.value) ? 'adoptMemberChanges'
            or jsonb_path_exists(coalesce(v.managed_asg,v.value),'$.workloads[*].adoptedInPlace'))
          and v.first_version<=s.base_version and (v.end_version is null or v.end_version>s.base_version))
      )) then raise exception 'ASG member adoption requires a capable Preview worker and publisher'; end if;
      return new;
    end $$`.execute(db);
  await sql`do $$ begin
    execute format('alter function require_asg_auto_adopt_reader() set search_path to pg_catalog, %I, pg_temp',current_schema());
  end $$`.execute(db);
  await sql`revoke all on function require_asg_auto_adopt_reader() from public`.execute(
    db,
  );
  await sql`create trigger require_asg_auto_adopt_reader before insert on change_set_preview for each row
    when (not new.read_asg_auto_adopt) execute function require_asg_auto_adopt_reader()`.execute(
    db,
  );
  await sql`create trigger require_asg_auto_adopt_reader before insert on version_commit for each row
    when (current_setting('nsgfw.asg_auto_adopt_publication',true) is distinct from new.set_id::text)
    execute function require_asg_auto_adopt_reader()`.execute(db);
  // The tool commits an automatic Adopt without a person, like a proven
  // closing one, unless its Preview holds a tool path.
  await sql`create or replace function capture_alert() returns trigger language plpgsql security definer as $$
    declare tenant text; subject text; detail text; submitted timestamptz;
    begin
      case tg_table_name
        when 'arm_deployment' then
          select tenant_id into strict tenant from environment where id=new.environment_id;
          subject:=new.environment_id; detail:=new.version;
        when 'resource_drift' then
          select tenant_id into strict tenant from environment where id=new.environment_id;
          subject:=new.resource_id; detail:=new.environment_id;
        when 'change_set_submission' then
          select tenant_id into strict tenant from change_set where id=new.set_id;
          if exists(select from change_set s where s.id=new.set_id and s.owner_id='tool:inventory-adopt'
              and (s.inventory_adopt @> '{"closesOnly":true}'::jsonb or s.inventory_adopt @> '{"automatic":true}'::jsonb)
              and not exists(select from change_set_preview p where p.set_id=s.id and p.revision=new.revision
                and p.result#>>'{toolPaths,hold}' is not null)) then
            return null;
          end if;
          subject:=new.set_id; detail:=new.revision; submitted:=new.submitted_at;
        when 'rule_expiry_notice' then
          tenant:=new.tenant_id; subject:=new.rule_id;
          detail:=concat_ws(' ',new.kind,to_char(new.expiry_date,'YYYY-MM-DD'),new.reason);
        when 'inventory_poll' then
          -- An automatic Adopt that has hung for an hour. A Tool path hold
          -- alerted at its Submission already.
          if exists(select from change_set s join change_set_preview p on p.set_id=s.id and p.revision=s.revision
              where s.id=new.stalled_adopt and p.result#>>'{toolPaths,hold}' is not null) then
            return null;
          end if;
          select s.tenant_id,s.revision::text into strict tenant,detail from change_set s where s.id=new.stalled_adopt;
          subject:=new.stalled_adopt; submitted:=new.automatic_since;
      end case;
      insert into alert_delivery(tenant_id,kind,subject,detail,channel,submitted_at)
        select tenant,tg_argv[0],subject,detail,overrides->'alertChannel',submitted from instance_settings
        where tenant_id=tenant and overrides->'alertChannel'->>'kind' in ('email','webhook')
        on conflict do nothing;
      return null;
    end $$`.execute(db);
  await sql`do $$ begin
    execute format('alter function capture_alert() set search_path to pg_catalog,%I,pg_temp',current_schema());
  end $$`.execute(db);
  await sql`revoke execute on function capture_alert() from public`.execute(db);
  await sql`create trigger alert_stalled_adopt after update of stalled_adopt on inventory_poll for each row
    when (new.stalled_adopt is not null and old.stalled_adopt is distinct from new.stalled_adopt)
    execute function capture_alert('waitingChangeSet')`.execute(db);
}
