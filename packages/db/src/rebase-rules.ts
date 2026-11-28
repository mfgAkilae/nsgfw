import type { Rule } from "@nsgfw/model";
import { replayRules, type Operation } from "./rule-operations.js";

export type AuthoredOperation = Operation & {
  author_id: string;
  author_tenant: string;
};
type Position = { id: string; peer: string; above: boolean };

/** Re-anchor the author's placements to surviving base Rules. A move carries
 * position only, so a concurrent edit to that Rule's fields survives. */
export function rebaseRules(
  base: Rule[],
  head: Rule[],
  operations: AuthoredOperation[],
) {
  const ours = replayRules(base, operations);
  const headById = new Map(head.map((rule) => [rule.id, rule]));
  const ownById = new Map(ours.map((rule) => [rule.id, rule]));
  const contents = new Map<string, AuthoredOperation>();
  const placements = new Map<string, AuthoredOperation>();
  for (const op of operations) {
    if (op.verb !== "move") contents.set(op.value.id, op);
    if (op.verb === "create" || op.verb === "move")
      placements.set(op.value.id, op);
  }
  const retained = new Map(headById);
  for (const id of contents.keys()) {
    const value = ownById.get(id);
    if (value) retained.set(id, value);
    else retained.delete(id);
  }
  // Keeping an edit to a Rule deleted by the other Commit restores its place
  // provisionally. The Author still resolves the whole-Rule conflict.
  const inserted = new Set(
    [...retained.keys()].filter((id) => !headById.has(id)),
  );
  const placed = new Set([...placements.keys(), ...inserted]);
  const groups = new Map<string | null, Rule[]>();
  let anchor: string | null = null;
  for (const rule of ours) {
    const value = retained.get(rule.id);
    if (!value) continue;
    if (!placed.has(rule.id)) {
      anchor = rule.id;
      continue;
    }
    const group = groups.get(anchor) ?? [];
    group.push(value);
    groups.set(anchor, group);
  }
  const rules = [...(groups.get(null) ?? [])];
  for (const row of head) {
    const value = retained.get(row.id);
    if (!value || placed.has(row.id)) continue;
    rules.push(value);
    for (const after of groups.get(row.id) ?? []) rules.push(after);
  }

  const normalized = normalizeRules(head, rules, contents, placements);
  return { ours, rules, normalized, placed };
}

export function normalizeRules(
  head: Rule[],
  rules: Rule[],
  contents: Map<string, AuthoredOperation>,
  placements: Map<string, AuthoredOperation>,
) {
  const headById = new Map(head.map((r) => [r.id, r]));
  const retained = new Set(rules.map((r) => r.id));
  // Replay the normalized operations on the new base. Insert/move rows in
  // their final order so every preceding anchor already exists when used.
  const normalized: AuthoredOperation[] = [];
  for (const [id, op] of contents) {
    const value = headById.get(id);
    if (!retained.has(id))
      normalized.push({
        ...op,
        verb: "delete",
        value: value ?? op.value,
        previous_id: null,
        next_id: null,
      });
  }
  for (const [index, value] of rules.entries()) {
    const content = contents.get(value.id),
      placement = placements.get(value.id);
    const neighbours = {
      previous_id: rules[index - 1]?.id ?? null,
      next_id: rules[index + 1]?.id ?? null,
    };
    if (!headById.has(value.id)) {
      const author = content ?? placement;
      if (author)
        normalized.push({ ...author, ...neighbours, verb: "create", value });
      continue;
    }
    if (content)
      normalized.push({ ...content, ...neighbours, verb: "edit", value });
    if (placement)
      normalized.push({ ...placement, ...neighbours, verb: "move", value });
  }
  return normalized;
}

/** Only a changed ordering of interacting opposite actions needs an Author.
 * The overlap predicate uses Coverage, packed services and the same NSG and direction. */
export function positionConflicts(
  ours: readonly Rule[],
  merged: readonly Rule[],
  placed: ReadonlySet<string>,
  overlaps: (a: string, b: string) => unknown,
  concurrent?: { base: Rule[]; head: Rule[]; moved: Set<string> },
): Position[] {
  const original = new Map(ours.map((rule, index) => [rule.id, index]));
  const indices = (rules: Rule[]) => new Map(rules.map((r, i) => [r.id, i]));
  const base = indices(concurrent?.base ?? []),
    head = indices(concurrent?.head ?? []);
  const compared = new Set<string>(),
    result: Position[] = [];
  for (const [i, a] of merged.entries()) {
    const old = original.get(a.id);
    if (!placed.has(a.id) || !a.enabled || old === undefined) continue;
    const baseA = base.get(a.id),
      headA = head.get(a.id);
    for (const [j, b] of merged.entries()) {
      const prior = original.get(b.id);
      if (!b.enabled || a.action === b.action || prior === undefined) continue;
      const above = old < prior;
      if (above === i < j) {
        // Our own anchor can undo a concurrent move of the very same Rule.
        // Compare the head with both the base and our intent in this case.
        if (!concurrent?.moved.has(a.id)) continue;
        const baseB = base.get(b.id),
          headB = head.get(b.id);
        if (
          baseA === undefined ||
          baseB === undefined ||
          headA === undefined ||
          headB === undefined ||
          headA < headB === baseA < baseB ||
          headA < headB === above
        )
          continue;
      }
      const key = JSON.stringify([a.id, b.id].sort());
      if (compared.has(key)) continue;
      compared.add(key);
      if (overlaps(a.id, b.id))
        result.push({ id: a.id, peer: b.id, above: old < prior });
    }
  }
  return result;
}
