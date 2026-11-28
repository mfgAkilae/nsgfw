import { sql, type RawBuilder, type Kysely } from "kysely";
import { createAccessScope } from "./013-scope-assignments.js";

export function retiredZoneValues(version: RawBuilder<unknown>) {
  return sql`
    with headers as (
      select value from version_fact where kind='nsg' and value ? 'retiredSubnet'
        and first_version<=${version} and (end_version is null or end_version>${version})
      union all
      select n from legacy_version_translation, lateral jsonb_array_elements(nsgs) n
        where version=${version} and n ? 'retiredSubnet'
    )
    select z.value || jsonb_build_object('prefixes',h.value->'retiredSubnet'->'prefixes',
      'vnetId',h.value->'retiredSubnet'->>'vnetId')
    from headers h cross join lateral (
      select value from rule_base_value where kind='zone' and id=h.value->>'zoneId'
        and first_version<=${version} and lower(value->>'managedNsgId')=lower(h.value->>'managedNsgId')
        and lower(value->>'subnetId')=lower(h.value->'retiredSubnet'->>'id')
      order by first_version desc limit 1
    ) z`;
}

export async function up(db: Kysely<unknown>) {
  // Resolve the association from the Version, including pre-interval snapshots.
  // A subnet can outlive both its Zone and its last complete observation.
  await sql`create function retired_zones_at(v integer) returns setof jsonb
    language sql stable as $$
    ${retiredZoneValues(sql`v`)} $$`.execute(db);
  // Removing the last active Zone cannot erase its VNet Scope simply because
  // the observed inventory is missing. The former Zone Scope itself expires.
  await createAccessScope(
    db,
    sql`
    union all select e.id,lower(z->>'vnetId'),regexp_replace(z->>'vnetId','^.*/','')
    from retired_zones_at((select max(number) from rule_base_version)) z
    join environment e on e.id::text=z->>'environmentId'
  `,
  );
  // Older publishers can also commit these Zone operations. A Restore can
  // reuse the former ID, but cannot re-grant its former Roles.
  await sql`create function expire_retired_zone_grants() returns trigger language plpgsql as $$
    begin
      if exists(select from zone_operation where set_id=new.set_id and revision<=new.revision and verb in ('remove','reinstate')) then
        delete from scope_assignment a using zone_operation o
        where o.set_id=new.set_id and o.revision<=new.revision and o.verb in ('remove','reinstate')
          and a.tenant_id=o.author_tenant and a.scope='zone:'||o.zone_id;
      end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger expire_zone_grants after insert on version_commit
    for each row execute function expire_retired_zone_grants()`.execute(db);
}
