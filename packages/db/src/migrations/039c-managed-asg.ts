import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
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
  for (const [table, previous, field] of [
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
  // A legacy worker finishing after a capable reader cannot remove VM or VMSS evidence.
  await sql`create function protect_workload_catalog() returns trigger language plpgsql as $$
    begin
      if old.snapshot->>'workloadCatalogComplete'='true' and new.complete and new.snapshot->>'workloadCatalogComplete' is distinct from 'true'
        then raise exception 'Workload catalog requires a capable inventory reader'; end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger protect_workload_catalog before update of snapshot on network_observation
    for each row execute function protect_workload_catalog()`.execute(db);
  await sql`create function require_managed_asg_reader() returns trigger language plpgsql security definer as $$
    begin
      if tg_table_name='version_commit' and current_setting('nsgfw.managed_asg_publication',true)=new.set_id::text then return new; end if;
      if exists(select from change_set s where s.id=new.set_id and (
        exists(select from rule_base_value v where v.kind='address' and v.value->>'kind'='managedAsg'
          and v.first_version<=s.base_version and (v.end_version is null or v.end_version>s.base_version))
        or exists(select from (select distinct on (object_id) value from object_operation
          where set_id=s.id and kind='addresses' and revision<=new.revision order by object_id,revision desc) latest
          where latest.value->>'kind'='managedAsg')
        or exists(select from version_fact f join environment e on e.id::text=f.id
          where f.kind='managedAsgHold' and e.tenant_id=s.tenant_id and f.first_version<=s.base_version
            and (f.end_version is null or f.end_version>s.base_version))
      )) then raise exception 'Managed ASG requires a capable Preview worker and publisher'; end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger require_managed_asg_reader before insert on change_set_preview for each row
    when (not new.read_managed_asgs) execute function require_managed_asg_reader()`.execute(
    db,
  );
  await sql`create trigger require_managed_asg_reader before insert on version_commit for each row execute function require_managed_asg_reader()`.execute(
    db,
  );
  // 039b serves the same endpoints but cannot project individual immutable
  // members. Keep its existing grants and unrelated objects available. These
  // tables have distinct migration owners and non-owner API/worker roles.
  const capable = sql`current_setting('nsgfw.managed_asg_reader',true) = '039c'`;
  const previewPayload = sql`coalesce(result->'preview' ?| array['managedAsgs','privateEndpoints'],false)
    or result->>'reason'='managedAsgWriterRequired'`;
  for (const [table, payload] of [
    ["rule_base_value", sql`value->>'kind'='managedAsg'`],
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
    if (table === "rule_base_value") {
      await sql`create policy normal_access on ${relation} using(true) with check(true)`.execute(
        db,
      );
    } else {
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
    }
    await sql`alter table ${relation} enable row level security`.execute(db);
    await sql`create policy managed_asg_payload on ${relation} as restrictive for select
      using (${capable} or (${payload}) is not true)`.execute(db);
  }
  // A 039b editor can no longer see this object. A create under the same
  // key, an edit or a delete must never replace the retained evidence.
  await sql`create function protect_managed_object_edit() returns trigger language plpgsql security definer as $$
    begin
      if current_setting('nsgfw.managed_asg_reader',true)='039c' then return new; end if;
      if new.kind='addresses' and (
        new.value->>'kind'='managedAsg' or
        (select value->>'kind' from object_operation where set_id=new.set_id and object_id=new.object_id
          and kind='addresses' order by revision desc limit 1)='managedAsg'
        or exists(select from change_set s join rule_base_value v on v.kind='address' and v.id=new.object_id
          and v.first_version<=s.base_version and (v.end_version is null or v.end_version>s.base_version)
          where s.id=new.set_id and v.value->>'kind'='managedAsg')
      ) then raise exception 'Managed Object requires a capable editor'; end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger protect_managed_object_edit before insert or update on object_operation
    for each row execute function protect_managed_object_edit()`.execute(db);
  await sql`do $$ begin execute format('alter function protect_managed_object_edit() set search_path to pg_catalog, %I, pg_temp',current_schema()); end $$`.execute(
    db,
  );
  await (
    await import("./managed-asg-execution-fence.js")
  ).installManagedAsgExecutionFence(db);
}
