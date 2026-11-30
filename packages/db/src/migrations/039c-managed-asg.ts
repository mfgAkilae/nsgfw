import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`alter table environment add column asg_pattern text not null default 'asg-{object}-{vnet}'`.execute(
    db,
  );
  await sql`alter table permission_check drop constraint permission_check_role_check,
    add check(role in ('Reader','Writer','ASG Writer'))`.execute(db);
  await sql`alter table change_set_preview add column read_managed_asgs boolean not null default false`.execute(
    db,
  );
  for (const [table, previous, field] of [
    ["change_set_preview", "read_external_asgs", "read_managed_asgs"],
    ["environment", "nsg_pattern", "asg_pattern"],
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
        or exists(select from object_operation o where o.set_id=s.id and o.revision<=new.revision and o.value->>'kind'='managedAsg')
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
  await (
    await import("./managed-asg-execution-fence.js")
  ).installManagedAsgExecutionFence(db);
}
