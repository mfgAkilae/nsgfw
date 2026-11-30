import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  validateRuleBase,
  type rulesAgainstCatalog,
  type Rule,
  type RuleBase,
  type TableAction,
} from "@nsgfw/model";

type Catalog = Pick<
  RuleBase,
  "zones" | "addresses" | "services" | "serviceGroups"
>;
export type RuleEdit = {
  verb: "create" | "edit";
  id: string;
  value: unknown;
  after?: string;
};
export type Operation = {
  placement_folder_id?: string | null;
  placement_folder_lost?: boolean | null;
  verb: "create" | "edit" | "delete" | "move";
  value: Rule;
  previous_id: string | null;
  next_id: string | null;
};
type Plan =
  | { operations: Operation[] }
  | { status: 404 | 409 }
  | {
      status: 422;
      body: {
        errors: { code: string; params: { path: (string | number)[] } }[];
      };
    };

function validateValues(
  catalog: Catalog,
  values: unknown[],
  prepared?: ReturnType<typeof rulesAgainstCatalog>,
) {
  const result = prepared
    ? prepared.validate(values)
    : validateRuleBase({ ...catalog, rules: values });
  if (result.ok)
    return {
      rules: Array.isArray(result.data) ? result.data : result.data.rules,
    };
  return {
    status: 422,
    body: {
      errors: result.errors.map((e) => ({
        ...e,
        params: { ...e.params, path: e.params.path.slice(2) },
      })),
    },
  } as const;
}

// The operation log can move a whole selection. Link by stable ID so replay is
// linear in Rules + operations even when thousands of Rules move to the top.
export function replayRules(
  committed: Rule[],
  operations: Operation[],
): Rule[] {
  if (!operations.length) return committed;
  const rows = new Map<string, Rule>();
  const previous = new Map<string, string | null>(),
    next = new Map<string | null, string | null>();
  function insert(rule: Rule, after: string | null) {
    const following = next.get(after) ?? null;
    rows.set(rule.id, rule);
    previous.set(rule.id, after);
    next.set(after, rule.id);
    next.set(rule.id, following);
    if (following !== null) previous.set(following, rule.id);
  }
  let tail: string | null = null;
  for (const rule of committed) {
    insert(rule, tail);
    tail = rule.id;
  }
  for (const op of operations) {
    const { id } = op.value;
    if (op.verb === "edit") {
      rows.set(id, op.value);
      continue;
    }
    // A move edits placement only, even when its recorded Rule predates a field edit.
    const value = op.verb === "move" ? rows.get(id) : op.value;
    if (!value || (op.verb === "delete" && !rows.has(id))) continue;
    if (op.verb === "move" || op.verb === "delete") {
      const before = previous.get(id) ?? null,
        after = next.get(id) ?? null;
      next.set(before, after);
      if (after !== null) previous.set(after, before);
      rows.delete(id);
      previous.delete(id);
      next.delete(id);
    }
    if (op.verb !== "delete") insert(value, op.previous_id);
  }
  const rules: Rule[] = [];
  for (let id = next.get(null); id != null; id = next.get(id)) {
    const rule = rows.get(id);
    if (!rule) throw new Error("Missing Rule in operation log");
    rules.push(rule);
  }
  return rules;
}

export function ruleOperation(
  verb: Operation["verb"],
  value: Rule,
  previous?: Rule,
  next?: Rule,
): Operation {
  return {
    verb,
    value,
    previous_id: previous?.id ?? null,
    next_id: next?.id ?? null,
  };
}

export function pastExpiry(rule: Rule) {
  return (
    rule.enabled &&
    rule.expiryDate !== undefined &&
    rule.expiryDate < new Date().toISOString().slice(0, 10)
  );
}

export function planRuleOperations(
  rules: Rule[],
  catalog: Catalog,
  touched: Set<string>,
  edit: RuleEdit | TableAction,
  prepared?: ReturnType<typeof rulesAgainstCatalog>,
): Plan {
  let operations: Operation[];
  if ("ids" in edit) {
    const ids = new Set(edit.ids);
    const selected = rules.filter((r) => ids.has(r.id));
    if (selected.length !== ids.size) return { status: 404 };
    if (edit.verb === "move") {
      const rest = rules.filter((r) => !ids.has(r.id));
      const target = rest.findIndex((r) => r.id === edit.target);
      if (target < 0) return { status: 409 };
      const at = target + Number(edit.side === "after");
      if (selected.every((r, i) => r === rules[at + i]))
        return { operations: [] };
      // Store each member's neighbours in the resulting global order.
      operations = selected.map((r, i) =>
        ruleOperation(
          "move",
          r,
          selected[i - 1] ?? rest[at - 1],
          selected[i + 1] ?? rest[at],
        ),
      );
    } else {
      operations = [];
      for (const [i, rule] of rules.entries()) {
        if (!ids.has(rule.id)) continue;
        if (edit.verb === "clone")
          operations.push(
            ruleOperation(
              "create",
              { ...rule, id: randomUUID() },
              rule,
              rules[i + 1],
            ),
          );
        else if (edit.verb === "delete")
          operations.push(
            ruleOperation("delete", rule, rules[i - 1], rules[i + 1]),
          );
        else {
          const enabled = edit.verb === "enable";
          if (rule.enabled !== enabled)
            operations.push(ruleOperation("edit", { ...rule, enabled }));
        }
      }
      // Bulk clones and toggles use the same model and catalog checks as the
      // side editor. Validate the entire selection before inserting any rows.
      if (operations.length && edit.verb !== "delete") {
        const validation = validateValues(
          catalog,
          operations.map((op) => op.value),
          prepared,
        );
        if (validation.status === 422) return validation;
      }
    }
  } else {
    const i = rules.findIndex((r) => r.id === edit.id);
    if (edit.verb === "create" && (i >= 0 || touched.has(edit.id)))
      return { status: 409 };
    if (edit.verb === "edit" && i < 0) return { status: 404 };
    const after =
      edit.after === undefined
        ? rules.length - 1
        : rules.findIndex((r) => r.id === edit.after);
    if (edit.after !== undefined && after < 0) return { status: 409 };
    const result = validateValues(catalog, [edit.value], prepared);
    if (result.status === 422) return result;
    const [rule] = result.rules;
    if (!rule || rule.id !== edit.id)
      return {
        status: 422,
        body: { errors: [{ code: "invalidField", params: { path: ["id"] } }] },
      };
    if (isDeepStrictEqual(rule, rules[i])) return { operations: [] };
    operations = [
      edit.verb === "edit"
        ? ruleOperation("edit", rule)
        : ruleOperation("create", rule, rules[after], rules[after + 1]),
    ];
  }
  const expired = operations.find(
    (op) =>
      (op.verb === "create" || op.verb === "edit") && pastExpiry(op.value),
  );
  if (expired)
    return {
      status: 422,
      body: {
        errors: [{ code: "pastExpiry", params: { path: ["expiryDate"] } }],
      },
    };
  return { operations };
}
