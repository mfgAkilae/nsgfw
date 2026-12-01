import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  // From 048 the Preview write plan holds the membership writes and their
  // edges (ADR 0023, ADR 0024). An older worker plans without them.
  await sql`alter table change_set_preview add column read_member_writes boolean not null default false`.execute(
    db,
  );
  await sql`do $$ declare entry record; begin
    for entry in select distinct a.grantee,a.privilege_type from pg_attribute c,lateral aclexplode(c.attacl) a
      where c.attrelid='change_set_preview'::regclass and c.attname='read_managed_asgs'
    loop execute format('grant %s(read_member_writes) on change_set_preview to %s',entry.privilege_type,
      case when entry.grantee=0 then 'public' else quote_ident(pg_get_userbyid(entry.grantee)) end); end loop;
  end $$`.execute(db);
  // Raising rolls back the older worker's queue DELETE, so a capable peer
  // computes the Preview of every Change set that can plan member steps.
  await sql`create function require_member_write_preview() returns trigger language plpgsql security definer set row_security=off as $$
    begin
      if exists(select from change_set s where s.id=new.set_id
        and exists(select from environment e where e.tenant_id=s.tenant_id and e.deployment_mode='ARM') and (
        exists(select from rule_base_value v where v.kind='managedAddress'
          and v.first_version<=s.base_version and (v.end_version is null or v.end_version>s.base_version))
        or exists(select from (select distinct on (object_id) value from object_operation
          where set_id=s.id and kind='addresses' and revision<=new.revision order by object_id,revision desc) latest
          where latest.value->>'kind'='managedAsg')
        or exists(select from deployed_member d join environment e on e.id=d.environment_id where e.tenant_id=s.tenant_id)
      )) then raise exception 'Member steps require a capable Preview worker'; end if;
      return new;
    end $$`.execute(db);
  await sql`do $$ begin execute format('alter function require_member_write_preview() set search_path to pg_catalog, %I, pg_temp',current_schema()); end $$`.execute(
    db,
  );
  await sql`revoke all on function require_member_write_preview() from public`.execute(
    db,
  );
  await sql`create trigger require_member_write_preview before insert on change_set_preview for each row
    when (not new.read_member_writes) execute function require_member_write_preview()`.execute(
    db,
  );
  // An older replica would count the plan without these writes and refresh
  // the Review at Commit. It sees no Preview and waits for a capable peer.
  await sql`create policy member_write_payload on change_set_preview as restrictive for select
    using (current_setting('nsgfw.member_write_reader',true) = '048' or not coalesce(
      result @? '$.plan.writes[*] ? (@.kind == "createAsg" || @.kind == "deleteAsg" || @.kind == "updateNic")',false))`.execute(
    db,
  );
  // 039c's default keeps GRANT-only access while no other policy exists.
  await sql`do $$ begin
    if exists(select from pg_catalog.pg_policy where polrelid='change_set_preview'::regclass
      and polname='nsgfw_managed_payload_default') then
      alter policy nsgfw_managed_payload_default on change_set_preview using(not exists(
        select from pg_catalog.pg_policy where polrelid='change_set_preview'::regclass
        and polname not in ('nsgfw_managed_payload_default','managed_asg_payload','member_write_payload')));
    end if;
  end $$`.execute(db);
}
