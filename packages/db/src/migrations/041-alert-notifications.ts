import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`create table alert_delivery (
    id uuid primary key default gen_random_uuid(),
    tenant_id text not null,
    kind text not null check(kind in ('deploymentFailed','newDrift','waitingChangeSet','expiryNotice','test')),
    subject text not null, detail text not null,
    channel jsonb not null check (
      case channel->>'kind'
        when 'webhook' then channel=jsonb_build_object('kind','webhook','format',channel->'format','secretName',channel->'secretName')
          and coalesce(channel->>'format' in ('teams','json') and channel->>'secretName' ~ '^[a-zA-Z0-9-]{1,127}$',false)
        when 'email' then channel=jsonb_build_object('kind','email','address',channel->'address')
          and coalesce(channel->>'address' ~ '^[^[:space:]/:@]+@[^[:space:]/:@]+$', false)
        else false end),
    submitted_at timestamptz,
    created_at timestamptz not null default clock_timestamp(),
    attempts integer not null default 0,
    status text not null default 'pending' check(status in ('pending','retry','sent','cancelled')),
    due_at timestamptz not null default clock_timestamp()
  )`.execute(db);
  await sql`create index alert_due on alert_delivery(tenant_id,due_at,id) where status in ('pending','retry')`.execute(
    db,
  );
  await sql`create index alert_recent on alert_delivery(tenant_id,created_at desc)`.execute(
    db,
  );
  // The expiry producer writes one row per audience. Send one channel notice
  // for the Rule, expiry date, notice kind and reason, regardless of recipient count.
  await sql`create unique index alert_expiry_once on alert_delivery(tenant_id,subject,detail) where kind='expiryNotice'`.execute(
    db,
  );
  // Rebase and Policy refresh keep a Submission's submitted_at. A person or the
  // tool sets it again when they submit, so it identifies one waiting period.
  await sql`create unique index alert_waiting_once on alert_delivery(tenant_id,subject,submitted_at) where kind='waitingChangeSet'`.execute(
    db,
  );
  await sql`create function capture_alert() returns trigger language plpgsql security definer as $$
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
          -- The tool commits a proven closing Adopt without a person unless its
          -- Preview holds a tool path.
          if exists(select from change_set s where s.id=new.set_id and s.owner_id='tool:inventory-adopt'
              and s.inventory_adopt @> '{"closesOnly":true}'::jsonb
              and not exists(select from change_set_preview p where p.set_id=s.id and p.revision=new.revision
                and p.result#>>'{toolPaths,hold}' is not null)) then
            return null;
          end if;
          subject:=new.set_id; detail:=new.revision; submitted:=new.submitted_at;
        when 'rule_expiry_notice' then
          tenant:=new.tenant_id; subject:=new.rule_id;
          detail:=concat_ws(' ',new.kind,to_char(new.expiry_date,'YYYY-MM-DD'),new.reason);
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
  await sql`create trigger alert_failed_insert after insert on arm_deployment for each row
    when(new.status='failed') execute function capture_alert('deploymentFailed')`.execute(
    db,
  );
  await sql`create trigger alert_failed after update of status on arm_deployment for each row
    when(new.status='failed' and old.status<>'failed') execute function capture_alert('deploymentFailed')`.execute(
    db,
  );
  await sql`create trigger alert_drift after insert on resource_drift for each row execute function capture_alert('newDrift')`.execute(
    db,
  );
  // The Drift producer reports a detection when the checkpoint or its differences change.
  await sql`create trigger alert_drift_change after update on resource_drift for each row
    when(old.baseline is distinct from new.baseline or old.differences is distinct from new.differences)
    execute function capture_alert('newDrift')`.execute(db);
  await sql`create trigger alert_submission after insert on change_set_submission for each row
    when(not new.policy_pending) execute function capture_alert('waitingChangeSet')`.execute(
    db,
  );
  await sql`create trigger alert_resubmission after update on change_set_submission for each row
    when(not new.policy_pending and (old.policy_pending or old.submitted_at is distinct from new.submitted_at))
    execute function capture_alert('waitingChangeSet')`.execute(db);
  await sql`create trigger alert_expiry after insert on rule_expiry_notice for each row execute function capture_alert('expiryNotice')`.execute(
    db,
  );
  // A later Policy denial replaces an earlier hold's reason under the same key.
  await sql`create trigger alert_expiry_reason after update of reason on rule_expiry_notice for each row
    when(old.reason is distinct from new.reason) execute function capture_alert('expiryNotice')`.execute(
    db,
  );
  await sql`do $$ declare principal name; begin
    for principal in select distinct r.rolname from pg_roles r join information_schema.column_privileges p
      on p.grantee=r.rolname and p.table_schema=current_schema() and p.privilege_type='UPDATE'
      where (p.table_name,p.column_name) in (('instance_settings','overrides'),('arm_deployment','status'))
    loop
      -- Both serving roles update settings. Only the API and combined hosting
      -- role can update the instance marker created by the recovery migration.
      if has_column_privilege(principal,'instance_settings','overrides','UPDATE')
        and has_column_privilege(principal,'nsgfw_instance','id','UPDATE') then
        execute format('grant select, insert(tenant_id,kind,subject,detail,channel) on alert_delivery to %I',principal);
      end if;
      if has_column_privilege(principal,'arm_deployment','status','UPDATE') then
        execute format('grant select, update(attempts,status,due_at) on alert_delivery to %I',principal);
      end if;
    end loop;
    -- The worker that records holds also records a later Policy denial.
    for principal in select distinct r.rolname from pg_class c,
      lateral aclexplode(c.relacl) a join pg_roles r on r.oid=a.grantee
      where c.oid='rule_expiry_notice'::regclass and a.grantee<>c.relowner and a.privilege_type='INSERT'
    loop
      execute format('grant update(reason) on rule_expiry_notice to %I',principal);
    end loop;
  end $$`.execute(db);
}
