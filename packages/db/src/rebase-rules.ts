import type { Rule } from "@nsgfw/model";
import { replayRules, type Operation } from "./rule-operations.js";

export type AuthoredOperation = Operation & {
  author_id: string;
  author_tenant: string;
};
export interface DisputedPosition {
  id: string;
  peer: string;
  ours: boolean;
  base: boolean | null;
  theirs: boolean | null;
}
export interface PositionEvidence extends DisputedPosition {
  baseVersion: number;
  theirsVersion: number;
  confirmed?: boolean;
}
export const pairKey = (a: string, b: string) =>
  JSON.stringify(a < b ? [a, b] : [b, a]);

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

/** Keep order evidence independent of fields: a whole-entity resolution may
 * change the actions or Coverage of either member of a disputed pair. */
export function disputedPositions(
  ours: readonly Rule[],
  merged: readonly Rule[],
  placed: ReadonlySet<string>,
  concurrent?: { base: Rule[]; head: Rule[]; moved: Set<string> },
  unresolvedRules: ReadonlySet<string> = new Set(),
): DisputedPosition[] {
  const original = new Map(ours.map((rule, index) => [rule.id, index]));
  const indices = (rules: Rule[]) => new Map(rules.map((r, i) => [r.id, i]));
  const base = indices(concurrent?.base ?? []),
    head = indices(concurrent?.head ?? []);
  const compared = new Set<string>(),
    result: DisputedPosition[] = [];
  for (const [i, a] of merged.entries()) {
    const old = original.get(a.id);
    if (!placed.has(a.id) || old === undefined) continue;
    const baseA = base.get(a.id),
      headA = head.get(a.id);
    for (const [j, b] of merged.entries()) {
      const prior = original.get(b.id);
      if (a.id === b.id || prior === undefined) continue;
      if (
        !unresolvedRules.has(a.id) &&
        !unresolvedRules.has(b.id) &&
        (!a.enabled || !b.enabled || a.action === b.action)
      )
        continue;
      const above = old < prior;
      const baseB = base.get(b.id),
        headB = head.get(b.id);
      const before =
        baseA === undefined || baseB === undefined ? null : baseA < baseB;
      const published =
        headA === undefined || headB === undefined ? null : headA < headB;
      // Either member can carry the published move which our anchor masks.
      const masked =
        before !== null &&
        published !== null &&
        before !== published &&
        published !== above &&
        (concurrent?.moved.has(a.id) || concurrent?.moved.has(b.id));
      const mergedAbove = i < j;
      if (above === mergedAbove && !masked) continue;
      const key = pairKey(a.id, b.id);
      if (compared.has(key)) continue;
      compared.add(key);
      result.push({
        id: a.id,
        peer: b.id,
        ours: above,
        base: before,
        theirs: published,
      });
    }
  }
  return result;
}

export function interactingPositions<T extends DisputedPosition>(
  positions: T[],
  rules: readonly Rule[],
  placed: ReadonlySet<string>,
  overlaps: (a: string, b: string) => unknown,
) {
  const byId = new Map(rules.map((rule, index) => [rule.id, { rule, index }]));
  return positions.flatMap((position) => {
    const a = byId.get(position.id),
      b = byId.get(position.peer);
    if (
      !placed.has(position.id) ||
      !a?.rule.enabled ||
      !b?.rule.enabled ||
      a.rule.action === b.rule.action ||
      !overlaps(position.id, position.peer)
    )
      return [];
    return [{ position, above: a.index < b.index }];
  });
}
