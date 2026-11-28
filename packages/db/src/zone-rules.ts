import { azureDefaults, type ManagedNsg, type NsgRule } from "@nsgfw/engine";
import type { Zone } from "@nsgfw/model";
import { sql, type Kysely } from "kysely";
import type { CoverageAccess } from "./coverage-access.js";
import type { Database } from "./index.js";

async function committedNsg(db: Kysely<Database>, zone: Zone, version: number) {
  const {
    rows: [header],
  } = await sql<{ zoneId: string }>`
    select value->>'zoneId' as "zoneId" from version_fact
    where kind='nsg' and id=${zone.managedNsgId} and end_version is null
      and not (value ? 'retiredSubnet')`.execute(db);
  if (!header) {
    // Versions predating interval storage keep the compiled NSGs in one snapshot.
    const {
      rows: [legacy],
    } = await sql<{ nsg: ManagedNsg }>`
      select nsg from legacy_version_translation, lateral jsonb_array_elements(nsgs) as nsg
      where version=${version} and nsg->>'zoneId'=${zone.id}
        and nsg->>'managedNsgId'=${zone.managedNsgId} and not (nsg ? 'retiredSubnet')`.execute(
      db,
    );
    return legacy?.nsg;
  }
  if (header.zoneId !== zone.id) return;
  const { rows } = await sql<{
    direction: "inbound" | "outbound";
    rule: NsgRule;
  }>`
    select value->>'direction' as direction, value->'rule' as rule from version_fact
    where kind='nsgRule' and end_version is null and value->>'nsg'=${zone.managedNsgId}`.execute(
    db,
  );
  const nsg: Pick<ManagedNsg, "inbound" | "outbound"> = {
    inbound: [],
    outbound: [],
  };
  for (const row of rows) nsg[row.direction].push(row.rule);
  return nsg;
}

export async function zoneRules(
  db: Kysely<Database>,
  tenant: string,
  access: CoverageAccess,
  id: string,
) {
  const {
    rows: [target],
  } = await sql<{ zone: Zone; environment: string; version: number }>`
      select z.value as zone, e.name as environment, (select max(number) from rule_base_version) as version
      from rule_base_value z join environment e on e.id::text=z.value->>'environmentId'
      where z.kind='zone' and z.id=${id} and z.end_version is null and e.tenant_id=${tenant}`.execute(
    db,
  );
  if (!target || !access.canReadZone(target.zone)) return;
  const nsg = await committedNsg(db, target.zone, target.version);
  if (!nsg) return { ...target, rules: [], directions: null };
  const evaluation = (direction: "inbound" | "outbound") =>
    [...nsg[direction], ...azureDefaults[direction]].sort(
      (a, b) => a.priority - b.priority,
    );
  const ruleIds = new Set<string>();
  for (const { origin } of [...nsg.inbound, ...nsg.outbound])
    if (origin.kind === "rule") ruleIds.add(origin.ruleId);
  // Number the entire committed Rule base before selecting just the origins written here.
  const { rows: rules } = await sql<{
    id: string;
    name: string;
    number: number;
  }>`
      select * from (
        select r.id, r.value->>'name' as name,
          (row_number() over (order by (p.value->>'position')::integer nulls last,r.id))::integer as number
        from rule_base_value r left join rule_base_value p
          on p.kind='placement' and p.id=r.id and p.end_version is null
        where r.kind='rule' and r.end_version is null
      ) numbered where id=any(${[...ruleIds]}::text[]) order by number`.execute(
    db,
  );
  return {
    ...target,
    rules,
    directions: {
      inbound: evaluation("inbound"),
      outbound: evaluation("outbound"),
    },
  };
}
