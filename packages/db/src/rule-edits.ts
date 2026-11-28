import {
  planRuleOperations,
  replayRules,
  type RuleEdit,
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

import { applyObject, prepareObject, type ObjectEdit } from "./object-edits.js";

import { auditTransaction, changeSetScopes } from "./audit-log.js";
import { editScopes, usersOfObject } from "./edit-audit-scopes.js";
type Author = { tenant: string; id: string; name?: string };
type Edit = { token: string } & (
  { verb: "discard" } | ObjectEdit | RuleEdit | TableAction
);

type Value = { id: string } & (
  | { kind: "rule"; value: Rule }
  | { kind: "placement"; value: { position: number } }
  | { kind: "address"; value: RuleBase["addresses"][number] }
  | { kind: "service"; value: RuleBase["services"][number] }
  | { kind: "serviceGroup"; value: RuleBase["serviceGroups"][number] }
  | { kind: "zone"; value: RuleBase["zones"][number] }
);

export async function baseline(db: Kysely<Database>, version: number) {
  const { rows } = await sql<Value>`select kind,id,value from rule_base_value
    where first_version <= ${version} and (end_version is null or end_version > ${version})
    order by kind,id`.execute(db);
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

export function ruleWorkspace(
  db: Kysely<Database>,
  author: Author,
  edit?: Edit,
) {
  return auditTransaction(db, async (trx, record) => {
    const identity = {
      tenantId: author.tenant,
      actorId: author.id,
      actor: author.name ?? author.id,
      kind: "changeSets",
      result: "success",
    };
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
    if (edit && edit.token !== token) return { status: 409 } as const;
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
      record({
        ...identity,
        action: "discardChangeSet",
        setId: set.id,
        subject: set.id,
        reason: "Discarded the current Change set",
        scopes: await changeSetScopes(trx, set.id),
      });
      return { status: 204 } as const;
    }
    const base = await baseline(trx, set?.base_version ?? head);
    const operations = set
      ? await trx
          .selectFrom("rule_operation")
          .select(["verb", "value", "previous_id", "next_id"])
          .where("set_id", "=", set.id)
          .orderBy("revision")
          .execute()
      : [];
    let rules = replayRules(base.rules, operations);
    const changed = new Set(operations.map((op) => op.value.id));
    const objectOps = set
      ? await trx
          .selectFrom("object_operation")
          .select(["kind", "object_id", "value"])
          .where("set_id", "=", set.id)
          .orderBy("revision")
          .execute()
      : [];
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
      await trx
        .updateTable("change_set")
        .set({ revision: active.revision })
        .where("id", "=", active.id)
        .execute();
      const pointer = await trx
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
      token = JSON.stringify([pointer.token, active.base_version]);
    }
    async function pinnedInventory() {
      if (!base.zones.length) return;
      const row = await trx
        .selectFrom("version_translation")
        .select("inventory")
        .where("version", "=", set?.base_version ?? head)
        .executeTakeFirst();
      return row?.inventory;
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
      const usedBy = usersOfObject(base, rules, edit.id);
      const previous = base[edit.collection].find((o) => o.id === edit.id);
      const inventory = usedBy.length ? await pinnedInventory() : undefined;
      const scopes = editScopes(base, usedBy, inventory);
      applyObject(base, edit.collection, edit.id, result.value);
      record({
        ...identity,
        action: edit.action + "Object",
        setId: active.id,
        subject:
          (result.value?.name ?? previous?.name ?? edit.id) +
          " [" +
          edit.id +
          "]",
        reason: "Changed " + edit.collection + " in the current Change set",
        scopes: [...scopes, ...editScopes(base, usedBy, inventory)],
      });
      changedObjects.add(edit.id);
      await updatePointer(active);
      return workspace();
    }
    const plan = planRuleOperations(rules, base, changed, edit);
    if ("status" in plan) return plan;
    const pending = plan.operations;
    const first = pending[0]?.value;
    if (!first) return workspace();
    const active = await ensureChangeSet();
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
    await updatePointer(active);
    const touched = new Set(pending.map((op) => op.value.id));
    const scopeRules = [
      ...rules.filter((r) => touched.has(r.id)),
      ...pending.map((op) => op.value),
    ];
    const subject = pending
      .map((op) => op.value.name + " [" + op.value.id + "]")
      .join(", ");
    record({
      ...identity,
      action: edit.verb + "Rule",
      setId: active.id,
      subject,
      reason:
        (pending.length === 1 && first.comment.trim()) ||
        "Changed Rules in the current Change set",
      ticket: pending.length === 1 ? first.ticketReference : null,
      scopes: editScopes(base, scopeRules, await pinnedInventory()),
    });
    for (const op of pending) changed.add(op.value.id);
    rules = replayRules(rules, pending);
    return workspace();
  });
}
