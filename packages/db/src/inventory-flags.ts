import { sql, type Kysely } from "kysely";
import { hasRole, type AccessGrant } from "@nsgfw/model/access";
import type { Zone } from "@nsgfw/model";
import type { Database } from "./index.js";
import { committedZonePath, scopeNodes } from "./access.js";

export type FlagResolution = {
  action: "forget" | "remove" | "rehome";
  source: string;
  destination?: string;
};
// Forget removes managed ownership. A retained observation from the old
// Environment can still contain the pair until the inventory is refreshed.
export async function uncoveredForgottenZones(
  db: Kysely<Database>,
  tenant: string,
  target?: { environmentId: string; subnetId: string },
) {
  const { rows } = await sql<{ value: Zone }>`
    select distinct o.value from zone_operation o
    join version_commit c on c.set_id=o.set_id and o.revision<=c.revision
    join change_set s on s.id=c.set_id and s.tenant_id=${tenant}
    where o.verb='remove' and o.pins#>>'{resolution,action}'='forget'
      and not exists(select from environment_member m
        where m.environment_id=(o.value->>'environmentId')::uuid
          and m.resource='/subscriptions/'||lower(split_part(o.value->>'subnetId','/',3)))
      ${
        target
          ? sql`and o.value->>'environmentId'=${target.environmentId}
        and lower(o.value->>'subnetId')=${target.subnetId.toLowerCase()}`
          : sql``
      }
  `.execute(db);
  return rows.map(({ value }) => value);
}

export async function flagOptions(
  db: Kysely<Database>,
  tenant: string,
  zone: Zone,
  grants: AccessGrant[],
) {
  const {
    rows: [flag],
  } = await sql<{
    reason: "subnetDeleted" | "subscriptionLeft";
    destination: string | null;
    fresh: boolean;
  }>`select f.reason, (source.inventory='verified' and (f.reason='subscriptionLeft' or exists(
        select from inventory_poll p join network_observation n on n.environment_id=p.environment_id and n.complete where p.environment_id=f.environment_id and p.available and p.revision=source.revision))) fresh,
    (select d.id from environment_member m join environment d on d.id=m.environment_id and d.tenant_id=f.tenant_id and d.inventory='verified'
      join inventory_poll p on p.environment_id=d.id and p.revision=d.revision and p.available
      join network_observation n on n.environment_id=d.id and n.complete
      where d.id<>f.environment_id and d.deployment_mode=source.deployment_mode and m.resource='/subscriptions/'||lower(split_part(f.value->>'subnetId','/',3))
        and exists(select from jsonb_array_elements(n.snapshot->'subnets') subnet where lower(subnet->>'id')=lower(f.value->>'subnetId') and lower(subnet->>'nsgId')=lower(f.value->>'managedNsgId'))
        and lower(p.facts->'bindings'->>lower(f.value->>'subnetId'))=lower(f.value->>'managedNsgId')) destination
    from inventory_zone_flag f join environment source on source.id=f.environment_id where f.tenant_id=${tenant} and f.zone=${zone.id} and f.environment_id=${zone.environmentId}`.execute(
    db,
  );
  if (!flag) return;
  const nodes = await scopeNodes(db, tenant);
  const admin = hasRole(grants, "admin", committedZonePath(nodes, zone));
  return {
    reason: flag.reason,
    admin,
    ...(!flag.fresh && { unavailable: true as const }),
    ...(admin &&
      flag.destination &&
      hasRole(grants, "admin", [
        "instance",
        "environment:" + flag.destination,
      ]) && { destination: flag.destination }),
  };
}

// The 036 sweep locks Environment before writing the observation. Match that
// order before reading either the snapshot or its trigger-maintained validity.
export async function lockInventoryObservations(
  db: Kysely<Database>,
  tenant: string,
  environments: readonly string[],
) {
  const ids = sql.join(environments.map((id) => sql`${id}::uuid`));
  await sql`select id from environment where tenant_id=${tenant} and id in (${ids})
    order by id for share`.execute(db);
  await sql`select n.environment_id from network_observation n
    join environment e on e.id=n.environment_id
    where e.tenant_id=${tenant} and n.environment_id in (${ids})
    order by n.environment_id for share of n`.execute(db);
}

export async function validInventoryProposal(
  db: Kysely<Database>,
  tenant: string,
  id: string,
) {
  const current =
    await sql`select from change_set s join inventory_poll p on s.id in (p.current_adopt,p.fallback_adopt)
    join environment e on e.id=p.environment_id and e.revision=p.revision and e.inventory='verified'
    where s.id=${id} and s.tenant_id=${tenant} and e.tenant_id=s.tenant_id and p.available
    and not (s.inventory_adopt ? 'validationFindings')
    and not exists(select from inventory_zone_flag f where f.tenant_id=s.tenant_id and (s.inventory_adopt->'zones') ? f.zone)
    and not exists(select from jsonb_array_elements(s.inventory_adopt->'facts') f where not exists(
      select from environment_member m where m.environment_id=e.id and m.resource='/subscriptions/'||split_part(f->>'id','/',3)))`.execute(
      db,
    );
  return current.rows.length === 1;
}

export async function resolutionAllowed(
  db: Kysely<Database>,
  tenant: string,
  zone: Zone,
  resolution: FlagResolution,
  grants: AccessGrant[],
) {
  const flag = await flagOptions(
    db,
    tenant,
    { ...zone, environmentId: resolution.source },
    grants,
  );
  if (!flag?.admin || flag.unavailable) return false;
  if (resolution.action === "remove") return flag.reason === "subnetDeleted";
  if (flag.reason !== "subscriptionLeft") return false;
  return (
    resolution.action === "forget" ||
    (!!flag.destination && flag.destination === resolution.destination)
  );
}

/** Whether the subnet of a Retired NSG is deleted, not only unseen: the latest
 * read of its Environment is complete, covers the subscription and lacks the
 * subnet, and no read shows the NSG on another subnet, as after a VNet move. */
export async function retiredSubnetDeleted(
  db: Kysely<Database>,
  environmentId: string,
  subnetId: string,
) {
  const id = subnetId.toLowerCase();
  const subscription = id.split("/")[2] ?? "";
  const { rows } =
    await sql`select from deployed_state s join environment e on e.id=s.environment_id and e.inventory='verified'
    join environment_member m on m.environment_id=e.id and m.resource=${"/subscriptions/" + subscription}
    join inventory_poll p on p.environment_id=e.id and p.revision=e.revision and p.available
      and (p.facts->'members') ? ${subscription} and not (p.facts->'bindings') ? ${id}
    join network_observation o on o.environment_id=e.id and o.complete
    where s.environment_id=${environmentId} and s.kind='subnet' and lower(s.resource_id)=${id}
      and not exists(select from rule_base_value z where z.kind='zone' and z.end_version is null and lower(z.value->>'subnetId')=${id})
      and not exists(select from jsonb_array_elements(o.snapshot->'subnets') subnet where lower(subnet->>'id')=${id})
      and not exists(select from network_observation other join environment peer on peer.id=other.environment_id and peer.tenant_id=e.tenant_id,
        jsonb_array_elements(other.snapshot->'subnets') subnet where lower(subnet->>'nsgId')=lower(s.value->>'nsgId'))
      and not exists(select from (select n from jsonb_array_elements(o.snapshot->'nsgs') n
          union all select n->'snapshot' from jsonb_array_elements(o.snapshot->'managedNsgs') n) nsg
        where lower(nsg.n->>'id')=lower(s.value->>'nsgId') and jsonb_array_length(nsg.n->'subnetIds')>0)`.execute(
      db,
    );
  return rows.length === 1;
}

// Keep a held write and its dependencies in the plan. It is ineligible for
// pre-check and dispatch until the responsible Zone has been resolved.
export async function heldResourceIds(db: Kysely<Database>, tenant: string) {
  const flags = await sql<{
    value: Zone;
  }>`select value from inventory_zone_flag where tenant_id=${tenant}`.execute(
    db,
  );
  return new Set(
    flags.rows.flatMap(({ value }) => [
      value.subnetId.toLowerCase(),
      value.managedNsgId.toLowerCase(),
    ]),
  );
}
