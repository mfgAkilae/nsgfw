import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  // The Rule Base update below fires the 039a trigger, which only tries the
  // database-wide Publication Lock. Wait for it before any table lock, as
  // publication does, so a concurrent publication cannot fail this migration.
  await sql`select pg_advisory_xact_lock(1314080582,69)`.execute(db);
  await sql`alter table environment add column asg_pattern text not null default 'asg-{object}-{vnet}'`.execute(
    db,
  );
  await sql`alter table permission_check add column asg_writer jsonb`.execute(
    db,
  );
  // A 039b permission recheck replaces the Writer row and invalidates optional
  // evidence. Let a capable Replica refresh it promptly after the old check.
  await sql`create function refresh_managed_asg_permissions() returns trigger language plpgsql as $$
    begin
      if current_setting('nsgfw.managed_asg_reader',true) is distinct from '039c' then
        new.next_check_at := least(new.next_check_at,clock_timestamp()+interval '1 minute');
      end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger refresh_managed_asg_permissions before insert or update of next_check_at on environment
    for each row execute function refresh_managed_asg_permissions()`.execute(
    db,
  );
  await sql`alter table change_set_preview add column read_managed_asgs boolean not null default false`.execute(
    db,
  );
  // 039b ignores this Kind in its Rule Base. Its Instance Version Difference
  // can still serialize value, so keep only the Object ID in that column.
  await sql`alter table rule_base_value drop constraint rule_base_value_kind_check,
    add check(kind in ('rule','placement','folder','address','managedAddress','zone','service','serviceGroup')),
    add column managed_asg jsonb`.execute(db);
  await sql`update rule_base_value set kind='managedAddress',managed_asg=value,value=jsonb_build_object('id',id)
    where kind='address' and value->>'kind'='managedAsg'`.execute(db);
  await sql`alter table rule_base_value add check (
    case when kind='managedAddress' then managed_asg is not null
      and managed_asg @> jsonb_build_object('id',id,'kind','managedAsg') and value=jsonb_build_object('id',id)
    else managed_asg is null and (kind='address' and value->>'kind'='managedAsg') is not true end),
    add exclude using gist (entity_key_range(id,id,'[]') with &&,int4range(first_version,end_version,'[)') with &&)
      where (kind in ('address','managedAddress'))`.execute(db);
  // Existing policies see the storage Kind and the ID-only value. A policy
  // written for logical Addresses cannot authorize pins on that basis.
  // Leave the table's RLS setting intact and never add permissive access.
  await sql`create policy managed_address_pins on rule_base_value as restrictive
    using (kind<>'managedAddress') with check (kind<>'managedAddress')`.execute(
    db,
  );
  for (const [table, previous, field] of [
    ["rule_base_value", "value", "managed_asg"],
    ["change_set_preview", "read_external_asgs", "read_managed_asgs"],
    ["environment", "nsg_pattern", "asg_pattern"],
    ["permission_check", "missing", "asg_writer"],
  ] as const) {
    await sql`do $$ declare entry record; begin
      for entry in select distinct a.grantee,a.privilege_type from pg_attribute c,lateral aclexplode(c.attacl) a
        where c.attrelid=${sql.lit(table)}::regclass and c.attname=${sql.lit(previous)}
      loop execute format('grant %s(%I) on %I to %s',entry.privilege_type,${sql.lit(field)},${sql.lit(table)},
        case when entry.grantee=0 then 'public' else quote_ident(pg_get_userbyid(entry.grantee)) end); end loop;
    end $$`.execute(db);
  }
  await (await import("./managed-asg-holds.js")).installManagedAsgHolds(db);
  // A legacy worker finishing after a capable reader cannot remove VM or VMSS evidence.
  await sql`create function protect_workload_catalog() returns trigger language plpgsql as $$
    begin
      if old.snapshot->>'workloadCatalogComplete'='true' and new.complete and new.snapshot->>'workloadCatalogComplete' is distinct from 'true'
        then raise exception 'Workload catalog requires a capable inventory reader'; end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger protect_workload_catalog before update of snapshot on network_observation
    for each row execute function protect_workload_catalog()`.execute(db);
  // WHEN runs with the invoker's privileges, before the definer checks the
  // retained data. row_security=off makes an incomplete definer check fail.
  const missingPins = sql`pg_catalog.row_security_active('rule_base_value'::regclass)
    or not pg_catalog.has_column_privilege('rule_base_value'::regclass,'managed_asg','SELECT')`;
  await sql`create function require_managed_asg_reader() returns trigger language plpgsql security definer set row_security=off as $$
    begin
      if exists(select from change_set s where s.id=new.set_id and (
        exists(select from rule_base_value v where v.kind='managedAddress'
          and v.first_version<=s.base_version and (v.end_version is null or v.end_version>s.base_version))
        or exists(select from (select distinct on (object_id) value from object_operation
          where set_id=s.id and kind='addresses' and revision<=new.revision order by object_id,revision desc) latest
          where latest.value->>'kind'='managedAsg')
        or exists(select from managed_asg_hold f join environment e on e.id::text=f.id
          where e.tenant_id=s.tenant_id and f.first_version<=s.base_version
            and (f.end_version is null or f.end_version>s.base_version))
      )) then raise exception 'Managed ASG requires a capable Preview worker and publisher'; end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger require_managed_asg_reader before insert on change_set_preview for each row
    when (not new.read_managed_asgs or not may_read_managed_asg_holds()) execute function require_managed_asg_reader()`.execute(
    db,
  );
  await sql`create trigger require_managed_asg_reader before insert on version_commit for each row
    when (current_setting('nsgfw.managed_asg_publication',true) is distinct from new.set_id::text or not may_read_managed_asg_holds())
    execute function require_managed_asg_reader()`.execute(db);
  // 039b serves the same endpoints but cannot project individual immutable
  // members. Keep its existing grants and unrelated objects available. These
  // tables have distinct migration owners and non-owner API/worker roles.
  const capable = sql`current_setting('nsgfw.managed_asg_reader',true) = '039c'`;
  const previewPayload = sql`coalesce(result->'preview' ?| array['managedAsgs','privateEndpoints'],false)
    or result->>'reason'='managedAsgWriterRequired'`;
  for (const [table, payload] of [
    ["object_operation", sql`value->>'kind'='managedAsg'`],
    ["superseded_operation", sql`operation#>>'{value,kind}'='managedAsg'`],
    [
      "rebase_conflict",
      sql`'managedAsg' in (base->>'kind',theirs->>'kind',ours->>'kind',resolution#>>'{value,kind}')`,
    ],
    ["change_set_preview", previewPayload],
    ["approved_preview", previewPayload],
  ] as const) {
    const relation = sql.table(table);
    const prior = await sql<{
      enabled: boolean;
    }>`select relrowsecurity as enabled from pg_catalog.pg_class
      where oid=${sql.lit(table)}::regclass`.execute(db);
    if (!prior.rows[0]?.enabled) {
      // Preserve the previous GRANT-only default until the operator adds a
      // policy. An existing RLS default-deny or a future custom policy must
      // retain its PostgreSQL role/command semantics.
      await sql`create policy nsgfw_managed_payload_default on ${relation} using(not exists(
        select from pg_catalog.pg_policy where polrelid=${sql.lit(table)}::regclass
        and polname not in ('nsgfw_managed_payload_default','managed_asg_payload')
      ))`.execute(db);
    }
    await sql`alter table ${relation} enable row level security`.execute(db);
    const reader =
      table === "change_set_preview" || table === "approved_preview"
        ? sql`(${capable} and may_read_managed_asg_holds())`
        : capable;
    await sql`create policy managed_asg_payload on ${relation} as restrictive for select
      using (${reader} or (${payload}) is not true)`.execute(db);
  }
  // A 039b editor can no longer see this object. A create under the same
  // key, an edit or a delete must never replace the retained evidence.
  await sql`create function protect_managed_object_edit() returns trigger language plpgsql security definer set row_security=off as $$
    begin
      if new.kind='addresses' and (
        new.value->>'kind'='managedAsg' or
        (select value->>'kind' from object_operation where set_id=new.set_id and object_id=new.object_id
          and kind='addresses' order by revision desc limit 1)='managedAsg'
        or exists(select from change_set s join rule_base_value v on v.kind='managedAddress' and v.id=new.object_id
          and v.first_version<=s.base_version and (v.end_version is null or v.end_version>s.base_version)
          where s.id=new.set_id)
      ) then raise exception 'Managed Object requires a capable editor'; end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger protect_managed_object_edit before insert or update on object_operation
    for each row when (current_setting('nsgfw.managed_asg_reader',true) is distinct from '039c' or ${missingPins})
    execute function protect_managed_object_edit()`.execute(db);
  await sql`do $$ begin execute format('alter function protect_managed_object_edit() set search_path to pg_catalog, %I, pg_temp',current_schema()); end $$`.execute(
    db,
  );
  await (
    await import("./managed-asg-execution-fence.js")
  ).installManagedAsgExecutionFence(db);
}
