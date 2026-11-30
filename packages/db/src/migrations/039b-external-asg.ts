import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`alter table object_operation add column asg_pin jsonb`.execute(db);
  await sql`alter table change_set_preview add column read_external_asgs boolean not null default false`.execute(
    db,
  );
  // Also preserve column-scoped INSERT for existing Preview writers.
  await sql`do $$ declare principal record; begin
    for principal in select distinct a.grantee from pg_attribute c, lateral aclexplode(c.attacl) a
      where c.attrelid='change_set_preview'::regclass and c.attname='read_inventory_adopt' and a.privilege_type='INSERT'
    loop
      execute format('grant insert(read_external_asgs) on change_set_preview to %s',
        case when principal.grantee=0 then 'public' else quote_ident(pg_get_userbyid(principal.grantee)) end);
    end loop;
  end $$`.execute(db);
  // finishPreview holds this exact revision FOR SHARE. Raising also rolls back
  // its queue DELETE so the old worker can release the claim for a capable peer.
  await sql`create function require_external_asg_preview() returns trigger language plpgsql security definer as $$
    begin
      if exists(select from change_set s where s.id=new.set_id and s.revision=new.revision and (
        s.inventory_adopt @> '{"facts":[{"kind":"externalAsg"}]}'
        or exists(select from rule_base_value v where v.kind='address' and v.value->>'kind'='externalAsg'
          and v.first_version<=s.base_version and (v.end_version is null or v.end_version>s.base_version))
        or exists(select from (select distinct on (object_id) value from object_operation
          where set_id=s.id and kind='addresses' and revision<=s.revision order by object_id,revision desc) latest
          where latest.value->>'kind'='externalAsg')
        or exists(select from version_fact f where f.kind='nsgRule'
          and f.first_version<=s.base_version and (f.end_version is null or f.end_version>s.base_version)
          and (f.value#>>'{rule,sourcePartition,0}'='asg' or f.value#>>'{rule,destinationPartition,0}'='asg'))
        or exists(select from deployed_state d join environment e on e.id=d.environment_id
          where e.tenant_id=s.tenant_id and d.kind='nsg'
          and d.value @? '$.*[*] ? (@.sourcePartition[0] == "asg" || @.destinationPartition[0] == "asg")')
      )) then
        raise exception 'External ASG Preview requires an ASG-capable worker';
      end if;
      return new;
    end $$`.execute(db);
  await sql`do $$ begin
    execute format('alter function require_external_asg_preview() set search_path to pg_catalog, %I, pg_temp',current_schema());
  end $$`.execute(db);
  await sql`revoke all on function require_external_asg_preview() from public`.execute(
    db,
  );
  await sql`create trigger require_external_asg_preview before insert on change_set_preview
    for each row when (not new.read_external_asgs) execute function require_external_asg_preview()`.execute(
    db,
  );
  await sql`create function protect_external_asg_inventory() returns trigger language plpgsql as $$
    begin
      if tg_table_name='inventory_poll' then
        if old.facts->>'asgCatalogComplete'='true' and
           new.facts->>'asgCatalogComplete' is distinct from 'true' then
          raise exception 'ASG catalog requires an ASG-capable inventory worker';
        end if;
      elsif old.snapshot ? 'externalAsgs' and new.complete and
            not coalesce(new.snapshot ? 'externalAsgs',false) then
        raise exception 'ASG catalog requires an ASG-capable inventory reader';
      end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger protect_external_asg_inventory before update of facts on inventory_poll
    for each row execute function protect_external_asg_inventory()`.execute(db);
  await sql`create trigger protect_external_asg_inventory before update of snapshot on network_observation
    for each row execute function protect_external_asg_inventory()`.execute(db);
  await sql`create function protect_external_asg_publication() returns trigger language plpgsql security definer as $$
    begin
      if current_setting('nsgfw.external_asg_publication',true) is distinct from new.set_id::text and (
        exists(select from rule_base_value where kind='address' and end_version is null and value->>'kind'='externalAsg')
        or exists(select from object_operation where set_id=new.set_id and revision<=new.revision and asg_pin is not null)
        or exists(select from version_fact where kind='inventory' and end_version is null
          and value->>'field'='externalAsgs' and (value->'entry') ? 'members')
        or exists(select from change_set s
          join environment e on e.tenant_id=s.tenant_id and e.inventory='verified'
          join inventory_poll p on p.environment_id=e.id and p.revision=e.revision and p.available
          where s.id=new.set_id and (p.facts->'facts') @> '[{"kind":"externalAsg"}]'::jsonb)
      ) then
        raise exception 'External ASG publication requires an ASG-capable publisher';
      end if;
      return new;
    end $$`.execute(db);
  await sql`do $$ begin
    execute format('alter function protect_external_asg_publication() set search_path to pg_catalog, %I, pg_temp',current_schema());
  end $$`.execute(db);
  await sql`create trigger protect_external_asg_publication before insert on version_commit
    for each row execute function protect_external_asg_publication()`.execute(
    db,
  );
}
