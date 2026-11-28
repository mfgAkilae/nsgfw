import { isDeepStrictEqual } from "node:util";
import {
  anyAddress,
  anyService,
  validateRuleBase,
  type Rule,
  type RuleBase,
  type ModelError,
} from "@nsgfw/model";
import { sql, type Kysely } from "kysely";
import type { Database } from "./index.js";

type Author = { tenant: string; id: string };
type Edit = { token: string } & (
  | { verb: "discard" }
  | { verb: "create" | "edit"; id: string; value: unknown; after?: string }
);

type Value = { id: string } & (
  | { kind: "rule"; value: Rule }
  | { kind: "placement"; value: { position: number } }
  | { kind: "address"; value: RuleBase["addresses"][number] }
  | { kind: "service"; value: RuleBase["services"][number] }
  | { kind: "serviceGroup"; value: RuleBase["serviceGroups"][number] }
  | { kind: "zone"; value: RuleBase["zones"][number] }
);

async function baseline(db: Kysely<Database>, version: number) {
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

function replayRules(
  committed: Rule[],
  operations: { value: Rule; next_id: string | null }[],
) {
  const rules = [...committed];
  const indexById = new Map(rules.map((rule, i) => [rule.id, i]));
  function apply(rule: Rule, next: string | null) {
    const existing = indexById.get(rule.id);
    if (existing !== undefined) {
      rules[existing] = rule;
      return;
    }
    const index =
      next === null ? rules.length : (indexById.get(next) ?? rules.length);
    rules.splice(index, 0, rule);
    rules
      .slice(index)
      .forEach((row, offset) => indexById.set(row.id, index + offset));
  }
  for (const op of operations) apply(op.value, op.next_id);
  const changed = new Set(operations.map((op) => op.value.id));
  return { rules, indexById, apply, changed };
}

export function ruleWorkspace(
  db: Kysely<Database>,
  author: Author,
  edit?: Edit,
) {
  return db.transaction().execute(async (trx) => {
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
      return { status: 204 } as const;
    }
    const base = await baseline(trx, set?.base_version ?? head);
    const operations = set
      ? await trx
          .selectFrom("rule_operation")
          .select(["value", "next_id"])
          .where("set_id", "=", set.id)
          .orderBy("revision")
          .execute()
      : [];
    const { rules, indexById, apply, changed } = replayRules(
      base.rules,
      operations,
    );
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
              }
            : null,
          addresses: [anyAddress, ...base.addresses, ...base.zones].map(option),
          services: [anyService, ...base.services, ...base.serviceGroups].map(
            option,
          ),
        },
      } as const;
    }
    if (!edit) return workspace();
    const index = indexById.get(edit.id);
    if (edit.verb === "create" && index !== undefined)
      return { status: 409 } as const;
    if (edit.verb === "edit" && index === undefined)
      return { status: 404 } as const;
    const after =
      edit.after === undefined ? rules.length - 1 : indexById.get(edit.after);
    if (after === undefined) return { status: 409 } as const;
    const next = rules[after + 1]?.id ?? null;
    // Existing rows are trusted persisted model values. Validate the new
    // Rule and all of its references against the selected Version's catalog.
    const result = validateRuleBase({ ...base, rules: [edit.value] });
    if (!result.ok)
      return {
        status: 422,
        body: {
          errors: result.errors.map((e) => ({
            ...e,
            params: { ...e.params, path: e.params.path.slice(2) },
          })),
        },
      } as const;
    const [rule] = result.data.rules;
    if (!rule) throw new Error("Validated candidate is missing its Rule");
    if (rule.id !== edit.id)
      return {
        status: 422,
        body: {
          errors: [
            { code: "invalidField", params: { path: ["id"] } },
          ] satisfies ModelError[],
        },
      } as const;
    if (index !== undefined && isDeepStrictEqual(rule, rules[index]))
      return workspace();
    if (
      rule.enabled &&
      rule.expiryDate &&
      rule.expiryDate < new Date().toISOString().slice(0, 10)
    )
      return {
        status: 422,
        body: {
          errors: [{ code: "pastExpiry", params: { path: ["expiryDate"] } }],
        },
      } as const;
    set ??= await trx
      .insertInto("change_set")
      .values({ ...owner, base_version: head })
      .returningAll()
      .executeTakeFirstOrThrow();
    set.revision++;
    await trx
      .insertInto("rule_operation")
      .values({
        set_id: set.id,
        revision: set.revision,
        rule_id: rule.id,
        author_tenant: author.tenant,
        author_id: author.id,
        verb: edit.verb,
        value: JSON.stringify(rule),
        previous_id: edit.verb === "create" ? (rules[after]?.id ?? null) : null,
        next_id: edit.verb === "create" ? next : null,
      })
      .execute();
    await trx
      .updateTable("change_set")
      .set({ revision: set.revision })
      .where("id", "=", set.id)
      .execute();
    const pointer = await trx
      .insertInto("current_change_set")
      .values({ ...owner, set_id: set.id })
      .onConflict((oc) =>
        oc.columns(["tenant_id", "owner_id"]).doUpdateSet((eb) => ({
          set_id: eb.ref("excluded.set_id"),
          token: eb.ref("excluded.token"),
        })),
      )
      .returning("token")
      .executeTakeFirstOrThrow();
    token = JSON.stringify([pointer.token, set.base_version]);
    changed.add(rule.id);
    apply(rule, next);
    return workspace();
  });
}
