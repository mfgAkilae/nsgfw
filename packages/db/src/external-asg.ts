import { sql, type Kysely, type Selectable } from "kysely";
import type { PlacementInventory } from "@nsgfw/engine";
import type { RuleBase } from "@nsgfw/model";
import type { ObservedExternalAsg } from "@nsgfw/model/inventory";
import type { Database } from "./index.js";

type Op = Pick<Selectable<Database["object_operation"]>, "value" | "asg_pin">;

export async function observedExternalAsg(
  db: Kysely<Database>,
  tenant: string,
  asgId: string,
) {
  const id = asgId.toLowerCase();
  const { rows } = await sql<{ asg: ObservedExternalAsg; environment: string }>`
    select a as asg,e.id as environment from inventory_poll p
    join environment e on e.id=p.environment_id and e.revision=p.revision
    join environment_member m on m.environment_id=e.id and m.resource='/subscriptions/'||split_part(${id},'/',3)
    cross join lateral jsonb_array_elements(p.facts->'facts') f
    cross join lateral (select f->'value' as a) external
    where e.tenant_id=${tenant} and e.inventory='verified' and p.available
      and p.facts->>'asgCatalogComplete'='true' and f->>'kind'='externalAsg' and f->>'id'=${id}
      and coalesce(a->>'owner','') <> (select lower(id::text) from nsgfw_instance)
  `.execute(db);
  return rows.length === 1 ? rows[0] : undefined;
}

export function externalAsgPins(
  inventory: PlacementInventory,
  addresses: RuleBase["addresses"],
  operations: readonly Op[],
) {
  const pinned = new Map(
    inventory.externalAsgs?.map((a) => [a.id.toLowerCase(), a]),
  );
  const addressesById = new Map(addresses.map((a) => [a.id, a]));
  for (const { value, asg_pin } of [...operations].reverse()) {
    if (!asg_pin || value?.kind !== "externalAsg") continue;
    const current = addressesById.get(value.id);
    const id = asg_pin.id.toLowerCase();
    if (current?.kind !== "externalAsg" || current.asgId.toLowerCase() !== id)
      continue;
    const existing = pinned.get(id);
    if (!existing || !("members" in existing)) pinned.set(id, asg_pin);
  }
  return pinned.size
    ? { ...inventory, externalAsgs: [...pinned.values()] }
    : inventory;
}
