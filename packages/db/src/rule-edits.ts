import {
  planRuleOperations,
  replayRules,
  type RuleEdit,
  type Operation,
} from "./rule-operations.js";
import {
  anyAddress,
  anyService,
  type Rule,
  type RuleBase,
  type TableAction,
} from "@nsgfw/model";
import { sql, type Kysely } from "kysely";
import type { Database } from "./index.js";
import {
  ruleOperations,
  objectOperations,
  lockDraftPublication,
} from "./effective-operations.js";

import { applyObject, prepareObject, type ObjectEdit } from "./object-edits.js";
import type { ZoneOnboardingInput } from "@nsgfw/model/inventory";
import {
  onboardingCandidate,
  onboardingZoneId,
  pinnedInventory,
  planOnboarding,
  zoneOperations,
  replayZones,
  proposalKey,
} from "./zone-onboarding.js";

type Author = { tenant: string; id: string };
type Edit =
  | ({ token: string } & (
      | { verb: "discard" }
      | ObjectEdit
      | RuleEdit
      | TableAction
      | ({ verb: "onboard" } & ZoneOnboardingInput)
    ))
  | { verb: "proposeZone"; environmentId: string; subnetId: string };

type Value = { id: string } & (
  | { kind: "rule"; value: Rule }
  | { kind: "placement"; value: { position: number } }
  | { kind: "address"; value: RuleBase["addresses"][number] }
  | { kind: "service"; value: RuleBase["services"][number] }
  | { kind: "serviceGroup"; value: RuleBase["serviceGroups"][number] }
  | { kind: "zone"; value: RuleBase["zones"][number] }
);

export async function baseline(
  db: Kysely<Database>,
  version: number,
  keys?: { ids: string[]; ruleOrder: boolean },
) {
  // A Revert needs only its retained keys, plus the global Rule order when
  // it must place a previously removed or moved Rule between its neighbours.
  const selected = keys
    ? sql`and (id=any(${keys.ids}::text[]) or (${keys.ruleOrder} and kind in ('rule','placement')))`
    : sql``;
  const { rows } = await sql<Value>`select kind,id,value from rule_base_value
    where first_version <= ${version} and (end_version is null or end_version > ${version})
    ${selected} order by kind,id`.execute(db);
  const rules: Rule[] = [],
    zones: RuleBase["zones"] = [],
    addresses: RuleBase["addresses"] = [],
    services: RuleBase["services"] = [],
    serviceGroups: RuleBase["serviceGroups"] = [];
  const positions = new Map<string, number>();
  for (const row of rows) {
    switch (row.kind) {
      case "rule":
        rules.push(row.value);
        break;
      case "placement":
        positions.set(row.id, row.value.position);
        break;
      case "zone":
        zones.push(row.value);
        break;
      case "address":
        addresses.push(row.value);
        break;
      case "service":
        services.push(row.value);
        break;
      case "serviceGroup":
        serviceGroups.push(row.value);
        break;
    }
  }
  rules.sort(
    (a, b) =>
      (positions.get(a.id) ?? Infinity) - (positions.get(b.id) ?? Infinity),
  );
  return { rules, zones, addresses, services, serviceGroups };
}

export async function appendRuleOperations(
  trx: Kysely<Database>,
  active: { id: string; revision: number },
  author: Author,
  pending: Operation[],
) {
  // Keep large selections below PostgreSQL's bind-parameter limit. The
  // whole request shares the author's transaction and a single new token.
  for (let i = 0; i < pending.length; i += 500) {
    const entries = pending.slice(i, i + 500).map((op) => ({
      ...op,
      set_id: active.id,
      revision: ++active.revision,
      rule_id: op.value.id,
      author_tenant: author.tenant,
      author_id: author.id,
      value: JSON.stringify(op.value),
    }));
    await trx.insertInto("rule_operation").values(entries).execute();
  }
}

export async function setCurrentRevision(
  trx: Kysely<Database>,
  owner: { tenant_id: string; owner_id: string },
  active: { id: string; revision: number },
) {
  await trx
    .updateTable("change_set")
    .set({ revision: active.revision })
    .where("id", "=", active.id)
    .execute();
  return trx
    .insertInto("current_change_set")
    .values({ ...owner, set_id: active.id })
    .onConflict((oc) =>
      oc.columns(["tenant_id", "owner_id"]).doUpdateSet((eb) => ({
        set_id: eb.ref("excluded.set_id"),
        token: eb.ref("excluded.token"),
      })),
    )
    .returning("token")
    .executeTakeFirstOrThrow();
}

export function ruleWorkspace(
  db: Kysely<Database>,
  author: Author,
  edit?: Edit,
) {
  return db.transaction().execute(async (trx) => {
    await lockDraftPublication(trx);
    // The preference row exists before any edits. Lock it even for the very
    // first write so two sessions cannot both create this person's first set.
    await trx
      .selectFrom("user_preferences")
      .select("object_id")
      .where("tenant_id", "=", author.tenant)
      .where("object_id", "=", author.id)
      .forUpdate()
      .executeTakeFirstOrThrow();
    const owner = { tenant_id: author.tenant, owner_id: author.id };
    const current = await trx
      .selectFrom("current_change_set")
      .select(["token", "set_id"])
      .where((eb) => eb.and(owner))
      .executeTakeFirst();
    let set = current?.set_id
      ? await trx
          .selectFrom("change_set")
          .selectAll()
          .where("id", "=", current.set_id)
          .where((eb) => eb.and(owner))
          .where("discarded", "=", false)
          .executeTakeFirstOrThrow()
      : undefined;
    const { number: head } = await trx
      .selectFrom("rule_base_version")
      .select("number")
      .orderBy("number", "desc")
      .limit(1)
      .executeTakeFirstOrThrow();
    let token = JSON.stringify([
      current?.token ?? [author.tenant, author.id],
      set?.base_version ?? head,
    ]);
    if (edit && "token" in edit && edit.token !== token)
      return { status: 409 } as const;
    if (edit?.verb === "discard") {
      if (!set) return { status: 404 } as const;
      await trx
        .updateTable("change_set")
        .set({ discarded: true })
        .where("id", "=", set.id)
        .execute();
      await trx
        .updateTable("current_change_set")
        .set({ set_id: null, token: sql<string>`gen_random_uuid()` })
        .where((eb) => eb.and(owner))
        .execute();
      return { status: 204 } as const;
    }
    if (edit && set && edit.verb !== "proposeZone" && edit.verb !== "onboard") {
      const ids = "ids" in edit ? edit.ids : [edit.id];
      const kind = edit.verb === "object" ? "object" : "rule";
      const open =
        await sql`select 1 from rebase_conflict where set_id=${set.id} and resolved_revision is null
        and ((kind=${kind} and entity_id=any(${ids}::text[])) or
        (${kind}::text=\'rule\' and kind=\'position\' and (entity_id=any(${ids}::text[]) or peer=any(${ids}::text[])))) limit 1`.execute(
          trx,
        );
      if (open.rows.length)
        return {
          status: 409,
          body: { reason: "unresolvedConflicts" },
        } as const;
    }
    const base = await baseline(trx, set?.base_version ?? head);
    const zoneOps = set ? await zoneOperations(trx, set.id) : [];
    const committedZones = base.zones;
    base.zones = replayZones(committedZones, zoneOps);
    const operations = set ? await ruleOperations(trx, set.id) : [];
    let rules = replayRules(base.rules, operations);
    const changed = new Set(operations.map((op) => op.value.id));
    const objectOps = set ? await objectOperations(trx, set.id) : [];
    for (const op of objectOps)
      applyObject(base, op.kind, op.object_id, op.value);
    const changedObjects = new Set(objectOps.map((op) => op.object_id));
    const catalog = await trx
      .selectFrom("service_tag_catalog")
      .select("names")
      .execute();
    const serviceTags = [
      ...new Set(catalog.flatMap((row) => row.names)),
    ].sort();
    function workspace() {
      const option = ({ id, name }: { id: string; name: string }) => ({
        id,
        name,
      });
      return {
        status: 200,
        body: {
          rules,
          token,
          authorId: author.id,
          changeSet: set
            ? {
                id: set.id,
                revision: set.revision,
                baseVersion: set.base_version,
                changedRuleIds: [...changed],
                changedObjectIds: [...changedObjects],
              }
            : null,
          objects: [...base.addresses, ...base.services, ...base.serviceGroups],
          zones: base.zones,
          serviceTags,
          addresses: [anyAddress, ...base.addresses, ...base.zones].map(option),
          services: [anyService, ...base.services, ...base.serviceGroups].map(
            option,
          ),
        },
      } as const;
    }
    if (!edit) return workspace();
    async function ensureChangeSet() {
      set ??= await trx
        .insertInto("change_set")
        .values({ ...owner, base_version: head })
        .returningAll()
        .executeTakeFirstOrThrow();
      return set;
    }
    async function updatePointer(active: NonNullable<typeof set>) {
      const pointer = await setCurrentRevision(trx, owner, active);
      token = JSON.stringify([pointer.token, active.base_version]);
    }
    if (edit.verb === "proposeZone" || edit.verb === "onboard") {
      if (
        base.zones.some(
          (z) => z.subnetId.toLowerCase() === edit.subnetId.toLowerCase(),
        )
      )
        return { status: 409, body: { reason: "alreadyOnboarded" } } as const;
      const stored = await trx
        .selectFrom("version_translation")
        .select("inventory")
        .where("version", "=", set?.base_version ?? head)
        .executeTakeFirst();
      const candidate = await onboardingCandidate(
        trx,
        author.tenant,
        edit.environmentId,
        edit.subnetId,
        pinnedInventory(
          stored?.inventory,
          committedZones,
          zoneOps.map((o) => o.pins),
        ),
      );
      if (!candidate)
        return {
          status: 409,
          body: { reason: "candidateUnavailable" },
        } as const;
      if (edit.verb === "proposeZone") {
        const name = base.zones.some(
          (z) => z.name.toLowerCase() === candidate.subnet.name.toLowerCase(),
        )
          ? candidate.vnetName + "-" + candidate.subnet.name
          : candidate.subnet.name;
        return {
          status: 200,
          body: {
            name,
            nsgName: candidate.nsgName,
            resourceGroup: candidate.resourceGroup,
            dnsServers: candidate.dnsServers,
            gateway: candidate.gateway,
            unfilteredEndpoints: candidate.unfilteredEndpoints,
            token,
            proposalKey: proposalKey(candidate),
          },
        } as const;
      }
      if (edit.proposalKey !== proposalKey(candidate))
        return { status: 409, body: { reason: "staleZoneProposal" } } as const;
      const plan = planOnboarding(
        candidate,
        { ...base, rules },
        edit,
        author.id,
        await onboardingZoneId(trx, author.tenant, edit.subnetId),
      );
      if (plan.status !== 200) return plan;
      const active = await ensureChangeSet();
      const stamp = {
        set_id: active.id,
        author_tenant: author.tenant,
        author_id: author.id,
      };
      await trx
        .insertInto("zone_operation")
        .values({
          ...stamp,
          revision: ++active.revision,
          zone_id: plan.zone.id,
          verb: "onboard",
          value: JSON.stringify(plan.zone),
          pins: JSON.stringify(plan.pins),
        })
        .execute();
      base.zones.push(plan.zone);
      for (const kind of ["addresses", "services"] as const) {
        for (const value of plan[kind]) {
          await trx
            .insertInto("object_operation")
            .values({
              ...stamp,
              revision: ++active.revision,
              kind,
              verb: "create",
              object_id: value.id,
              value: JSON.stringify(value),
            })
            .execute();
          applyObject(base, kind, value.id, value);
          changedObjects.add(value.id);
        }
      }
      if (plan.rule) {
        await trx
          .insertInto("rule_operation")
          .values({
            ...stamp,
            revision: ++active.revision,
            verb: "create",
            rule_id: plan.rule.id,
            previous_id: rules.at(-1)?.id ?? null,
            next_id: null,
            value: JSON.stringify(plan.rule),
          })
          .execute();
        rules.push(plan.rule);
        changed.add(plan.rule.id);
      }
      await updatePointer(active);
      return workspace();
    }
    if (edit.verb === "object") {
      const result = prepareObject({ ...base, rules }, edit, serviceTags);
      if (result.status !== 200) return result;
      if (result.unchanged) return workspace();
      const active = await ensureChangeSet();
      await trx
        .insertInto("object_operation")
        .values({
          set_id: active.id,
          revision: ++active.revision,
          object_id: edit.id,
          author_tenant: author.tenant,
          author_id: author.id,
          kind: edit.collection,
          verb: edit.action,
          value: result.value === null ? null : JSON.stringify(result.value),
        })
        .execute();
      applyObject(base, edit.collection, edit.id, result.value);
      changedObjects.add(edit.id);
      await updatePointer(active);
      return workspace();
    }
    const plan = planRuleOperations(rules, base, changed, edit);
    if ("status" in plan) return plan;
    const pending = plan.operations;
    if (!pending.length) return workspace();
    const active = await ensureChangeSet();
    await appendRuleOperations(trx, active, author, pending);
    await updatePointer(active);
    for (const op of pending) changed.add(op.value.id);
    rules = replayRules(rules, pending);
    return workspace();
  });
}
