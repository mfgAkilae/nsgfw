import { isDeepStrictEqual } from "node:util";
import { sql, type Kysely, type Selectable } from "kysely";
import type { PlacementInventory } from "@nsgfw/engine";
import type { RuleBase } from "@nsgfw/model";
import type { ObservedExternalAsg } from "@nsgfw/model/inventory";
import type { Database } from "./index.js";

type Op = Pick<Selectable<Database["object_operation"]>, "value" | "asg_pin">;

export function newExternalAsgBinding(
  previous: Op["value"] | undefined,
  value: Op["value"],
) {
  if (value?.kind !== "externalAsg") return;
  const id = value.asgId.toLowerCase();
  if (previous?.kind !== "externalAsg" || previous.asgId.toLowerCase() !== id)
    return id;
}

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
      and lower(coalesce(a->>'owner','')) <> (select lower(id::text) from nsgfw_instance)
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
    if (!existing || !("members" in existing) || existing.missing)
      pinned.set(id, asg_pin);
  }
  return pinned.size
    ? { ...inventory, externalAsgs: [...pinned.values()] }
    : inventory;
}

type ObjectOperation = Selectable<Database["object_operation"]>;

export async function refreshExternalAsgPins(
  db: Kysely<Database>,
  tenant: string,
  source: {
    base: Pick<RuleBase, "addresses">;
    objects: readonly ObjectOperation[];
    stored: { inventory: PlacementInventory } | null;
  },
) {
  const current = new Map(source.objects.map((op) => [op.object_id, op]));
  const versionAsgs = new Set(
    source.stored?.inventory.externalAsgs?.flatMap((a) =>
      "members" in a && !a.missing ? [a.id.toLowerCase()] : [],
    ),
  );
  const refreshed: { operation: ObjectOperation; pin: ObservedExternalAsg }[] =
    [];
  const previous = new Map(source.base.addresses.map((a) => [a.id, a]));
  for (const operation of current.values()) {
    const id = newExternalAsgBinding(
      previous.get(operation.object_id),
      operation.value,
    );
    if (!id) continue;
    const observed = await observedExternalAsg(db, tenant, id);
    if (!observed) return;
    // The current observation verifies the binding. A Version's accepted
    // membership changes only through inventory adoption.
    if (versionAsgs.has(id)) continue;
    const original = source.objects.findLast(
      (op) =>
        op.object_id === operation.object_id &&
        op.asg_pin?.id.toLowerCase() === id,
    )?.asg_pin;
    if (!isDeepStrictEqual(original, observed.asg))
      refreshed.push({ operation, pin: observed.asg });
  }
  return refreshed;
}
