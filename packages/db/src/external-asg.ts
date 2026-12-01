import { isDeepStrictEqual } from "node:util";
import { sql, type Kysely, type Selectable } from "kysely";
import type { PlacementInventory } from "@nsgfw/engine";
import type { RuleBase } from "@nsgfw/model";
import type { ObservedExternalAsg } from "@nsgfw/model/inventory";
import type { Database } from "./index.js";
import { ruleBaseIntervals, versionEntities } from "./version-values.js";

type Op = Pick<Selectable<Database["object_operation"]>, "value" | "asg_pin">;
const key = (id: string) => id.toLowerCase();

type Named = { id: string; name: string };
/** An ASG that an External ASG object references while a Managed ASG pin
 * holds it too. The tool would write its membership and adopt the changes
 * it reads back, so it is either one or the other (ADR 0006). */
export interface AsgObjectPair {
  asgId: string;
  external: Named[];
  managed: Named[];
}

export function asgObjectPairs(
  addresses: RuleBase["addresses"],
): AsgObjectPair[] {
  const external = new Map<string, Named[]>();
  const managed = new Map<string, Named[]>();
  const add = (map: Map<string, Named[]>, id: string, o: Named) =>
    map.set(id, [...(map.get(id) ?? []), { id: o.id, name: o.name }]);
  for (const o of addresses)
    if (o.kind === "externalAsg") add(external, key(o.asgId), o);
    else if (o.kind === "managedAsg")
      for (const id of new Set(
        o.workloads.flatMap((w) =>
          w.managedAsgId ? [key(w.managedAsgId)] : [],
        ),
      ))
        add(managed, id, o);
  const byId = (a: Named, b: Named) => a.id.localeCompare(b.id);
  return [...external]
    .flatMap(([asgId, objects]) => {
      const pinned = managed.get(asgId);
      return pinned
        ? [
            {
              asgId,
              external: objects.toSorted(byId),
              managed: pinned.toSorted(byId),
            },
          ]
        : [];
    })
    .sort((a, b) => a.asgId.localeCompare(b.asgId));
}

/** The ASGs of the pairs. */
export const pairedAsgs = (addresses: RuleBase["addresses"]) =>
  new Set(asgObjectPairs(addresses).map((p) => p.asgId));

const pairObjects = (pair: AsgObjectPair) => [
  ...pair.external,
  ...pair.managed,
];
const pairKeys = (addresses: RuleBase["addresses"]) =>
  new Set(
    asgObjectPairs(addresses).flatMap((p) =>
      pairObjects(p).map((o) => p.asgId + "|" + o.id),
    ),
  );

/** The refusal of a change from `before` to `after` that puts an Object in a
 * pair on an ASG it did not share in `before`: a new pair, an Object joining
 * one, or an Object of one reaching another ASG. Any other edit of a pair
 * `before` holds goes ahead. With `id`, only the pairs of that Object count. */
export function asgPairRefusal(
  before: RuleBase["addresses"],
  after: RuleBase["addresses"],
  path: string,
  id?: string,
) {
  const known = pairKeys(before);
  const pair = asgObjectPairs(after).find((p) => {
    const objects = pairObjects(p);
    return (
      (id === undefined || objects.some((o) => o.id === id)) &&
      objects.some((o) => !known.has(p.asgId + "|" + o.id))
    );
  });
  if (!pair) return undefined;
  return {
    status: 422,
    body: {
      errors: [
        {
          code: "asgExternalAndManaged",
          params: {
            path: [path],
            value: pair.asgId,
            objects: pairObjects(pair),
          },
        },
      ],
    },
  } as const;
}

/** The pairs the newest Version holds. A Rule base from before the check can
 * hold one: it stays valid, Health reports it, and automatic adoption and
 * Overwrites of its ASG pause until an edit separates the Objects. */
export async function ruleBaseAsgPairs(db: Kysely<Database>) {
  const head = await db
    .selectFrom("rule_base_version")
    .select("number")
    .orderBy("number", "desc")
    .executeTakeFirst();
  if (!head) return [];
  const addresses = (
    await versionEntities(db, head.number, await ruleBaseIntervals(db))
      .where("kind", "=", "address")
      .where(sql<boolean>`value->>'kind' in ('managedAsg','externalAsg')`)
      .execute()
  ).flatMap((v) => (v.kind === "address" ? [v.value] : []));
  return asgObjectPairs(addresses);
}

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
