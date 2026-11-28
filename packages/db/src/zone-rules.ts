import {
  azureDefaults,
  filtersPrivateEndpoints,
  type PlacementInventory,
  type ManagedNsg,
  type NsgRule,
} from "@nsgfw/engine";
import type { Zone } from "@nsgfw/model";
import { hasRole, scopePath } from "@nsgfw/model/access";
import { sql, type Kysely } from "kysely";
import { scopeNodes, sessionGrants, type AccessActor } from "./access.js";
import type { Database } from "./index.js";

function postureExceptions(
  inventory: Partial<PlacementInventory> | undefined,
  subnetId: string,
) {
  const matches = (id: string) => id.toLowerCase() === subnetId.toLowerCase();
  const subnet = inventory?.subnets?.find((s) => matches(s.id));
  const gateway =
    inventory?.applicationGatewayV2SubnetIds?.some(matches) ?? null;
  const ips = subnet?.privateEndpointIps;
  const membership = inventory?.privateEndpointSubnetIds?.some(matches);
  const present = Boolean(ips?.length || membership);
  let unfilteredEndpoints: boolean | null = null;
  if (!present && (ips !== undefined || membership !== undefined))
    unfilteredEndpoints = false;
  else if (subnet && filtersPrivateEndpoints(subnet))
    unfilteredEndpoints = false;
  else if (
    present &&
    subnet?.privateEndpointNetworkPolicies &&
    (subnet.region ||
      ["Disabled", "RouteTableEnabled"].includes(
        subnet.privateEndpointNetworkPolicies,
      ))
  )
    unfilteredEndpoints = true;
  return { gateway, unfilteredEndpoints };
}

// Only reconstruct the three inventory collections needed by this Zone. The
// field list distinguishes an empty collection from one the Version never pinned.
async function committedPosture(
  db: Kysely<Database>,
  zone: Zone,
  version: number,
) {
  const id = zone.subnetId.toLowerCase();
  const {
    rows: [facts],
  } = await sql<{ inventory: Partial<PlacementInventory> }>`
    with entries as (
      select value->>'field' as field, value->'entry' as entry from version_fact
      where kind='inventory' and end_version is null
        and lower(coalesce(value->'entry'->>'id',value->>'entry'))=${id}
    )
    select jsonb_object_agg(field,coalesce(
      (select jsonb_agg(entry) from entries e where e.field=f.field),'[]'::jsonb
    )) as inventory from version_fact m, lateral jsonb_array_elements_text(m.value) f(field)
    where m.kind='inventoryFields' and m.id='fields' and m.end_version is null
      and f.field in ('subnets','applicationGatewayV2SubnetIds','privateEndpointSubnetIds')
    group by m.id`.execute(db);
  const pinned =
    facts ??
    (await db
      .selectFrom("legacy_version_translation")
      .select("inventory")
      .where("version", "=", version)
      .executeTakeFirst());
  return postureExceptions(pinned?.inventory, zone.subnetId);
}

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

export function zoneRules(
  db: Kysely<Database>,
  tenant: string,
  actor: AccessActor,
  id: string,
) {
  return db
    .transaction()
    .setIsolationLevel("repeatable read")
    .execute(async (trx) => {
      const {
        rows: [target],
      } = await sql<{ zone: Zone; environment: string; version: number }>`
      select z.value as zone, e.name as environment, (select max(number) from rule_base_version) as version
      from rule_base_value z join environment e on e.id::text=z.value->>'environmentId'
      where z.kind='zone' and z.id=${id} and z.end_version is null and e.tenant_id=${tenant}`.execute(
        trx,
      );
      if (!target) return;
      // Other requests renew idle_until. A snapshot read must not try to lock
      // an auth_session row that another request may already have renewed.
      const grants = await sessionGrants(trx, tenant, actor, "snapshot");
      const path = scopePath(await scopeNodes(trx, tenant), "zone:" + id);
      if (
        !hasRole(
          grants,
          "viewer",
          path.length
            ? path
            : ["instance", "environment:" + target.zone.environmentId],
        )
      )
        return;

      const exceptions = await committedPosture(
        trx,
        target.zone,
        target.version,
      );
      const nsg = await committedNsg(trx, target.zone, target.version);
      if (!nsg) return { ...target, exceptions, rules: [], directions: null };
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
        trx,
      );
      return {
        ...target,
        exceptions,
        rules,
        directions: {
          inbound: evaluation("inbound"),
          outbound: evaluation("outbound"),
        },
      };
    });
}
