import { isDeepStrictEqual } from "node:util";
import { sql, type Kysely } from "kysely";
import { closingAdoptEnvironments, type translateDraft } from "@nsgfw/engine";
import type { RuleBase } from "@nsgfw/model";
import type { Database } from "./index.js";
import type { Fact, InventoryProposal, PollFacts } from "./inventory-delta.js";
import { ruleBaseIntervals, versionEntities } from "./version-values.js";

const key = (s: string) => s.toLowerCase();
const subscription = (id: string) => key(id).split("/")[2] ?? "";
type Address = { subnetId: string; address: string };

function normalized(addresses: readonly Address[]) {
  return addresses
    .map((c) => ({ subnetId: key(c.subnetId), address: c.address }))
    .sort(
      (a, b) =>
        a.subnetId.localeCompare(b.subnetId) ||
        a.address.localeCompare(b.address),
    );
}

/** ADR 0006: a deleted ASG member and a changed member IP. Only a complete
 * workload catalog of the member's subscription proves either. */
export function memberFacts(
  addresses: RuleBase["addresses"],
  environment: string,
  poll: PollFacts,
): Fact[] {
  if (!poll.workloadCatalogComplete) return [];
  const nics = new Map(poll.networkInterfaces.map((n) => [key(n.id), n]));
  const endpoints = new Map(poll.privateEndpoints.map((e) => [key(e.id), e]));
  const facts = new Map<string, Fact>();
  for (const object of addresses) {
    if (object.kind !== "managedAsg") continue;
    for (const member of object.workloads) {
      const id = key(member.id);
      if (
        facts.has(id) ||
        member.environmentId !== environment ||
        !poll.members.includes(subscription(id))
      )
        continue;
      let observed: readonly Address[] | undefined;
      if (member.kind === "nic") observed = nics.get(id)?.ipConfigurations;
      else {
        const interfaces = endpoints
          .get(id)
          ?.networkInterfaceIds.map((nic) => nics.get(key(nic)));
        if (interfaces?.some((nic) => !nic)) continue;
        observed = interfaces?.flatMap((nic) => nic?.ipConfigurations ?? []);
      }
      if (!observed) {
        facts.set(id, { kind: "member", id, value: null });
        continue;
      }
      const [first, ...rest] = normalized(observed);
      if (
        !first ||
        isDeepStrictEqual([first, ...rest], normalized(member.addresses))
      )
        continue;
      facts.set(id, {
        kind: "member",
        id,
        value: { addresses: [first, ...rest] },
      });
    }
  }
  return [...facts.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** A deleted member leaves every ASG object, a changed one keeps its pin. */
export function applyMemberFacts<T extends Pick<RuleBase, "addresses">>(
  base: T,
  facts: readonly Fact[],
): T {
  const members = new Map(
    facts.flatMap((f) => (f.kind === "member" ? [[f.id, f.value]] : [])),
  );
  if (!members.size) return base;
  return {
    ...base,
    addresses: base.addresses.map((object) =>
      object.kind === "managedAsg" &&
      object.workloads.some((w) => members.has(key(w.id)))
        ? {
            ...object,
            workloads: object.workloads.flatMap((w) => {
              const value = members.get(key(w.id));
              if (value === undefined) return [w];
              return value ? [{ ...w, addresses: value.addresses }] : [];
            }),
          }
        : object,
    ),
  };
}

/** ASGs whose every External ASG object adopts all member changes. */
export function automaticExternalAsgs(addresses: RuleBase["addresses"]) {
  const flags = new Map<string, boolean>();
  for (const o of addresses)
    if (o.kind === "externalAsg")
      flags.set(
        key(o.asgId),
        (flags.get(key(o.asgId)) ?? true) && !!o.adoptMemberChanges,
      );
  return new Set([...flags].flatMap(([id, on]) => (on ? [id] : [])));
}

export function automaticFacts(
  facts: readonly Fact[],
  addresses: RuleBase["addresses"],
) {
  const external = automaticExternalAsgs(addresses);
  return (
    facts.length > 0 &&
    facts.every(
      (f) =>
        f.kind === "member" || (f.kind === "externalAsg" && external.has(f.id)),
    )
  );
}

/** The Environments an Adopt without Approval carries, or undefined when it
 * needs Approval. The switch is read from the Rule base being committed. */
export function automaticAdoptEnvironments(
  adopt: InventoryProposal | null,
  candidate: Pick<RuleBase, "addresses">,
  result: ReturnType<typeof translateDraft>,
) {
  if (!adopt) return undefined;
  if (!adopt.automatic) return closingAdoptEnvironments(result);
  if (!automaticFacts(adopt.facts, candidate.addresses)) return undefined;
  const changed = new Set(result.preview.nsgs.map((n) => key(n.managedNsgId)));
  const environments = new Set([adopt.environment]);
  for (const zone of [
    ...result.previous.base.zones,
    ...result.snapshot.base.zones,
  ])
    if (changed.has(key(zone.managedNsgId)))
      environments.add(zone.environmentId);
  return [...environments].sort();
}

/** Azure takes a deleted network interface out of every ASG with it. Once the
 * Version no longer pins it and its subscription's inventory lacks it, record
 * that leave: no member step can write it, and verification would read 404. */
export async function recordDeletedMembers(
  db: Kysely<Database>,
  environment: string,
  version: number,
) {
  const stored = await db
    .selectFrom("version_translation")
    .select("inventory")
    .where("version", "=", version)
    .executeTakeFirst();
  const inventory = stored?.inventory;
  if (!inventory?.networkInterfaces || !inventory.subscriptions) return;
  const { rows } = await sql<{
    id: string;
  }>`select resource_id id from deployed_member where environment_id=${environment}
    and kind='nic' and value->'asgs' is distinct from '[]'::jsonb`.execute(db);
  if (!rows.length) return;
  const observed = new Set(
    inventory.subscriptions
      .filter((s) => s.environmentId === environment)
      .map((s) => key(s.id)),
  );
  const present = new Set(inventory.networkInterfaces.map((n) => key(n.id)));
  const pinned = new Set(
    (
      await versionEntities(db, version, await ruleBaseIntervals(db))
        .where("kind", "=", "address")
        .where(sql<boolean>`value->>'kind'='managedAsg'`)
        .execute()
    ).flatMap((v) =>
      v.kind === "address" && v.value.kind === "managedAsg"
        ? v.value.workloads.map((w) => key(w.id))
        : [],
    ),
  );
  const gone = rows
    .map((r) => r.id)
    .filter(
      (id) =>
        !pinned.has(key(id)) &&
        !present.has(key(id)) &&
        observed.has("/subscriptions/" + subscription(id)),
    );
  if (gone.length)
    await sql`update deployed_member set value=jsonb_set(value,'{asgs}','[]'::jsonb),
      arm_state=jsonb_set(arm_state,'{asgs}','[]'::jsonb),confirmed_at=clock_timestamp()
      where environment_id=${environment} and kind='nic' and resource_id=any(${gone}::text[])`.execute(
      db,
    );
}
