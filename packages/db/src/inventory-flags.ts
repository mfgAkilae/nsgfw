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
        select from inventory_poll p where p.environment_id=f.environment_id and p.available and p.revision=source.revision))) fresh,
    (select d.id from environment_member m join environment d on d.id=m.environment_id and d.tenant_id=f.tenant_id and d.inventory='verified'
      join inventory_poll p on p.environment_id=d.id and p.revision=d.revision and p.available
      where d.id<>f.environment_id and d.deployment_mode=source.deployment_mode and m.resource='/subscriptions/'||lower(split_part(f.value->>'subnetId','/',3))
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
