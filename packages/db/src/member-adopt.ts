import { isDeepStrictEqual } from "node:util";
import { sql, type Kysely } from "kysely";
import {
  closingAdoptEnvironments,
  referenceAdoptable,
  translateDraft,
  TranslationValidationError,
  type DraftInput,
  type PlacementInventory,
} from "@nsgfw/engine";
import type { RuleBase } from "@nsgfw/model";
import type {
  NetworkObservation,
  ObservedExternalAsg,
} from "@nsgfw/model/inventory";
import type { Database } from "./index.js";
import {
  applyFacts,
  type Fact,
  type InventoryProposal,
  type PollFacts,
} from "./inventory-delta.js";
import { pairedAsgs } from "./external-asg.js";
import { pinnedTranslation } from "./pinned-translation.js";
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
 * workload catalog of the member's subscription shows either, and a deletion
 * also needs an ARM GET that answered 404. */
export function memberFacts(
  addresses: RuleBase["addresses"],
  environment: string,
  poll: PollFacts,
): Fact[] {
  if (!poll.workloadCatalogComplete) return [];
  const nics = new Map(poll.networkInterfaces.map((n) => [key(n.id), n]));
  const endpoints = new Map(poll.privateEndpoints.map((e) => [key(e.id), e]));
  const deleted = new Set(poll.deletedMembers);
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
        if (deleted.has(id)) facts.set(id, { kind: "member", id, value: null });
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

/** The operator switch for automatic adoption and adoption in place. */
export async function asgAutoAdoptEnabled(db: Kysely<Database>) {
  const { rows } = await sql<{
    enabled: boolean;
  }>`select asg_auto_adopt_enabled() enabled`.execute(db);
  return rows[0]?.enabled === true;
}

/** The operator switch for adopting private endpoint switches and dual-stack
 * External ASG members automatically. */
export async function referenceAdoptEnabled(db: Kysely<Database>) {
  const { rows } = await sql<{
    enabled: boolean;
  }>`select pe_dualstack_adopt_enabled() enabled`.execute(db);
  return rows[0]?.enabled === true;
}

/** ADR 0006: the Managed ASGs with open Drift, on the ASG itself or on a
 * network interface or private endpoint whose Azure membership names it.
 * Their references match members the Version does not record. Drift is no
 * part of the inventory poll, so a Commit reads it again. */
export async function driftedManagedAsgs(db: Kysely<Database>, tenant: string) {
  const { rows } = await sql<{
    kind: "asg" | "nic";
    resource_id: string;
    baseline: { asgs?: string[] };
    differences: { field: string }[];
  }>`select d.kind,d.resource_id,d.baseline,d.differences from resource_drift d
    join environment e on e.id=d.environment_id where e.tenant_id=${tenant} and d.kind in ('asg','nic')`.execute(
    db,
  );
  const asgs = new Set<string>();
  for (const row of rows) {
    if (row.kind === "asg") asgs.add(key(row.resource_id));
    for (const { field } of row.differences) {
      const [, asg] =
        /^(?:ipv6)?applicationSecurityGroups\/(.+)$/i.exec(field) ?? [];
      if (asg) asgs.add(key(asg));
      // Azure took a deleted network interface out of every ASG.
      else if (field === "resource")
        for (const id of row.baseline.asgs ?? []) asgs.add(key(id));
    }
  }
  return [...asgs].sort();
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

/** ASGs whose every External ASG object adopts all member changes. An ASG a
 * Managed ASG pin holds too pauses: the tool writes its membership, and
 * adopting what it reads back would loop with the membership Overwrite. */
export function automaticExternalAsgs(addresses: RuleBase["addresses"]) {
  const flags = new Map<string, boolean>();
  for (const o of addresses)
    if (o.kind === "externalAsg")
      flags.set(
        key(o.asgId),
        (flags.get(key(o.asgId)) ?? true) && !!o.adoptMemberChanges,
      );
  const paired = pairedAsgs(addresses);
  return new Set(
    [...flags].flatMap(([id, on]) => (on && !paired.has(id) ? [id] : [])),
  );
}

export function automaticFacts(
  facts: readonly Fact[],
  addresses: RuleBase["addresses"],
  references: readonly Fact[] = [],
) {
  const external = automaticExternalAsgs(addresses);
  return (
    facts.length > 0 &&
    facts.every(
      (f) =>
        f.kind === "member" ||
        (f.kind === "externalAsg" && external.has(f.id)) ||
        references.includes(f),
    )
  );
}

const endpointSubnets = (inventory: PlacementInventory) =>
  new Set(inventory.privateEndpointSubnetIds?.map(key));

/** ADR 0006: a subnet that got its first private endpoint or lost its last,
 * and nothing else about it changed. */
export function switchesReference(inventory: PlacementInventory, fact: Fact) {
  if (fact.kind !== "subnet" || !fact.value) return false;
  const old = inventory.subnets?.find((s) => key(s.id) === fact.id);
  if (!old) return false;
  const had =
    !!old.privateEndpointIps?.length || endpointSubnets(inventory).has(fact.id);
  const has = !!fact.value.privateEndpointIps?.length || fact.endpoint;
  return (
    had !== has &&
    fact.gateway ===
      inventory.applicationGatewayV2SubnetIds.some(
        (id) => key(id) === fact.id,
      ) &&
    isDeepStrictEqual(
      { ...old, privateEndpointIps: undefined },
      { ...fact.value, privateEndpointIps: undefined },
    )
  );
}

const dualStack = (member: ObservedExternalAsg["members"][number]) =>
  !member.privateEndpoint &&
  member.addresses.some((c) => c.address.includes(":")) &&
  member.addresses.some((c) => !c.address.includes(":"));

/** ADR 0006: the new dual-stack members of an External ASG whose objects do
 * not all adopt member changes, added to the members the Version records.
 * Every other change of that ASG waits for the next observation. */
export function dualStackJoins(
  inventory: PlacementInventory,
  addresses: RuleBase["addresses"],
  facts: readonly Fact[],
): Fact[] {
  const automatic = automaticExternalAsgs(addresses);
  const objects = new Set(
    addresses.flatMap((o) => (o.kind === "externalAsg" ? [key(o.asgId)] : [])),
  );
  const recorded = new Map(
    (inventory.externalAsgs ?? []).flatMap((a) =>
      "members" in a && !a.missing ? [[key(a.id), a] as const] : [],
    ),
  );
  return facts.flatMap((fact): Fact[] => {
    if (
      fact.kind !== "externalAsg" ||
      !fact.value ||
      automatic.has(fact.id) ||
      !objects.has(fact.id)
    )
      return [];
    const old = recorded.get(fact.id);
    if (!old) return [];
    const known = new Set(old.members.map((m) => key(m.id)));
    const joined = fact.value.members.filter(
      (m) => !known.has(key(m.id)) && dualStack(m),
    );
    if (!joined.length) return [];
    return [
      {
        kind: "externalAsg",
        id: fact.id,
        value: {
          ...old,
          members: [...old.members, ...joined].sort((a, b) =>
            key(a.id).localeCompare(key(b.id)),
          ),
        },
      },
    ];
  });
}

/** The facts of an Adopt that switch a Zone between ASG references and member
 * IPs, or that add dual-stack members to an External ASG. */
export function referenceFacts(
  inventory: PlacementInventory,
  addresses: RuleBase["addresses"],
  facts: readonly Fact[],
) {
  return facts.filter(
    (f) =>
      switchesReference(inventory, f) ||
      isDeepStrictEqual(dualStackJoins(inventory, addresses, [f]), [f]),
  );
}

/** ADR 0006: whether switch and dual-stack facts adopt without Approval.
 * Translated on their own, they may change how NSGs carry ASG members, but
 * open no flow except to and from the IPv6 addresses of the new members.
 * An External ASG whose observation changed and a Managed ASG with open Drift
 * are unsettled: their references match members the Version does not
 * record. */
export function referenceAdopt(
  input: Pick<DraftInput, "baseline" | "stored">,
  facts: readonly Fact[],
  unsettledAsgIds: readonly string[] = [],
) {
  const { baseline, stored } = input;
  if (!stored || !facts.length) return false;
  const switched = new Set(
    facts.flatMap((f) => (f.kind === "subnet" ? [f.id] : [])),
  );
  const recorded = new Map(
    (stored.inventory.externalAsgs ?? []).flatMap((a) =>
      "members" in a
        ? [[key(a.id), new Set(a.members.map((m) => key(m.id)))]]
        : [],
    ),
  );
  const joins = facts.flatMap((f) =>
    f.kind === "externalAsg" && f.value
      ? [
          {
            asgId: f.id,
            ipv6: f.value.members
              .filter((m) => !recorded.get(f.id)?.has(key(m.id)))
              .flatMap((m) =>
                m.addresses.flatMap((c) =>
                  c.address.includes(":") ? [c.address] : [],
                ),
              ),
          },
        ]
      : [],
  );
  try {
    const result = translateDraft({
      baseline,
      candidate: baseline,
      stored,
      inventoryAdopt: true,
      engineReview: "ordinary",
      candidateInventory: applyFacts(stored.inventory, baseline.zones, facts),
      edits: [],
    });
    return referenceAdoptable(result, {
      switchedZoneIds: baseline.zones
        .filter((z) => switched.has(key(z.subnetId)))
        .map((z) => z.id),
      joins,
      unsettledAsgIds,
    });
  } catch (error) {
    if (
      error instanceof TranslationValidationError ||
      error instanceof RangeError
    )
      return false;
    throw error;
  }
}

/** The Environments an Adopt without Approval carries, or undefined when it
 * needs Approval. The switch of an Object is read from the Rule base being
 * committed. The operator switch for private endpoint switches and dual-stack
 * members, and Managed ASG Drift, are read from db, which a publication
 * passes as its transaction. */
export async function automaticAdoptEnvironments(
  db: Kysely<Database>,
  tenant: string,
  adopt: InventoryProposal | null,
  candidate: Pick<RuleBase, "addresses">,
  result: ReturnType<typeof translateDraft>,
) {
  if (!adopt) return undefined;
  if (!adopt.automatic) return closingAdoptEnvironments(result);
  const references = referenceFacts(
    result.previous.inventory,
    candidate.addresses,
    adopt.facts,
  );
  if (!automaticFacts(adopt.facts, candidate.addresses, references))
    return undefined;
  if (
    references.length &&
    (!(await referenceAdoptEnabled(db)) ||
      !referenceAdopt(
        { baseline: result.previous.base, stored: result.previous },
        references,
        await driftedManagedAsgs(db, tenant),
      ))
  )
    return undefined;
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

/** ADR 0006 with an External ASG object that adopts member changes: a new
 * member and a proven leave go ahead without Approval. Resource Graph can omit
 * a network interface, so a member has left only once ARM showed it deleted
 * or without the ASG on its IPv4 IP configurations, and the ASG is gone only
 * once ARM showed it deleted. A fact keeps every other member, which waits for
 * an Adopt with Approval. */
export function provenExternalFacts(
  inventory: PlacementInventory,
  poll: PollFacts,
  facts: readonly Fact[],
): Fact[] {
  const before = new Map(
    (inventory.externalAsgs ?? []).flatMap((a) =>
      "members" in a && !a.missing ? [[key(a.id), a] as const] : [],
    ),
  );
  const deleted = new Set(poll.deletedMembers);
  const deletedAsgs = new Set(poll.deletedAsgs);
  const held = new Map(Object.entries(poll.memberAsgs ?? {}));
  return facts.flatMap((fact) => {
    if (fact.kind !== "externalAsg") return [];
    if (!fact.value) return deletedAsgs.has(fact.id) ? [fact] : [];
    const old = before.get(fact.id);
    if (!old) return [fact];
    const kept = new Set(fact.value.members.map((m) => key(m.id)));
    const unproven = old.members.filter((m) => {
      const id = key(m.id);
      const asgs = held.get(id);
      return (
        !kept.has(id) && !deleted.has(id) && !(asgs && !asgs.includes(fact.id))
      );
    });
    if (!unproven.length) return [fact];
    const value = {
      ...fact.value,
      members: [...fact.value.members, ...unproven].sort((a, b) =>
        key(a.id).localeCompare(key(b.id)),
      ),
    };
    return isDeepStrictEqual(value, old) ? [] : [{ ...fact, value }];
  });
}

/** What a Resource Graph read no longer shows and an ARM GET must prove: the
 * members of the Environment's ASG objects, and the network interfaces still
 * in one of its Managed ASGs, that a complete workload catalog lacks; the
 * members an External ASG that adopts member changes lost, or that ASG; and
 * an ASG adopted in place but not marked yet that the ASG listing lacks. */
export async function memberEvidenceCandidates(
  db: Kysely<Database>,
  environment: string,
  network: NetworkObservation,
  subscriptions: readonly string[],
) {
  const observed = new Set(subscriptions.map(key));
  const present = new Set(
    [...network.networkInterfaces, ...network.privateEndpoints].map((r) =>
      key(r.id),
    ),
  );
  const head = await db
    .selectFrom("rule_base_version")
    .select("number")
    .orderBy("number", "desc")
    .executeTakeFirst();
  const addresses = head
    ? (
        await versionEntities(db, head.number, await ruleBaseIntervals(db))
          .where("kind", "=", "address")
          .where(sql<boolean>`value->>'kind' in ('managedAsg','externalAsg')`)
          .execute()
      ).flatMap((v) => (v.kind === "address" ? [v.value] : []))
    : [];
  const candidates: string[] = [];
  if (network.workloadCatalogComplete) {
    const { rows } = await sql<{
      id: string;
    }>`select resource_id id from deployed_member where environment_id=${environment}
      and kind='nic' and value->'asgs' is distinct from '[]'::jsonb`.execute(
      db,
    );
    for (const id of [
      ...addresses.flatMap((o) =>
        o.kind === "managedAsg"
          ? o.workloads.flatMap((w) =>
              w.environmentId === environment ? [key(w.id)] : [],
            )
          : [],
      ),
      ...rows.map((r) => key(r.id)),
    ])
      if (!present.has(id)) candidates.push(id);
  }
  const automatic = automaticExternalAsgs(addresses);
  if (head && network.externalAsgs && automatic.size) {
    const current = new Map(network.externalAsgs.map((a) => [key(a.id), a]));
    const stored = (await pinnedTranslation(db, head.number))?.stored;
    for (const asg of stored?.inventory.externalAsgs ?? []) {
      const id = key(asg.id);
      if (!("members" in asg) || asg.missing || !automatic.has(id)) continue;
      const after = current.get(id);
      if (!after) {
        candidates.push(id);
        continue;
      }
      const kept = new Set(after.members.map((m) => key(m.id)));
      for (const member of asg.members)
        if (!kept.has(key(member.id))) candidates.push(key(member.id));
    }
  }
  if (network.externalAsgs) {
    const listed = new Set(network.externalAsgs.map((a) => key(a.id)));
    const { rows } = await sql<{
      id: string;
    }>`select resource_id id from deployed_member where environment_id=${environment}
      and kind='asg' and jsonb_typeof(arm_state->'tags'->'nsgfw-managed-by') is distinct from 'string'`.execute(
      db,
    );
    for (const { id } of rows)
      if (!listed.has(key(id))) candidates.push(key(id));
  }
  return [...new Set(candidates)]
    .filter((id) => observed.has(subscription(id)))
    .sort();
}

/** Azure takes a deleted network interface out of every ASG with it. Once the
 * Version no longer pins it and an ARM GET answered 404 for it, record that
 * leave: no member step can write it, and verification would read 404. */
export async function recordDeletedMembers(
  db: Kysely<Database>,
  environment: string,
  version: number,
) {
  const proof = await sql<{
    deleted: string[] | null;
  }>`select facts->'deletedMembers' deleted from inventory_poll where environment_id=${environment}`.execute(
    db,
  );
  const deleted = new Set(proof.rows[0]?.deleted?.map(key));
  if (!deleted.size) return;
  const { rows } = await sql<{
    id: string;
  }>`select resource_id id from deployed_member where environment_id=${environment}
    and kind='nic' and value->'asgs' is distinct from '[]'::jsonb`.execute(db);
  if (!rows.length) return;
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
    .filter((id) => !pinned.has(key(id)) && deleted.has(key(id)));
  if (gone.length)
    await sql`update deployed_member set value=jsonb_set(value,'{asgs}','[]'::jsonb),
      arm_state=jsonb_set(arm_state,'{asgs}','[]'::jsonb),confirmed_at=clock_timestamp()
      where environment_id=${environment} and kind='nic' and resource_id=any(${gone}::text[])`.execute(
      db,
    );
}
