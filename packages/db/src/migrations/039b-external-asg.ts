import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`alter table object_operation add column asg_pin jsonb`.execute(db);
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
