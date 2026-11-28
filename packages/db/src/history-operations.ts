import { isDeepStrictEqual as equal } from "node:util";
import type { Rule } from "@nsgfw/model";
import type { Operation } from "./rule-operations.js";

export class HistoryConflict extends Error {}

// Invert only the keys written by the selected Commit. Never overwrite a
// subsequent edit to the same entity, or resurrect one deleted since.
export function valueChanges<T extends { id: string }>(
  latest: T[],
  target: T[],
  committed?: { values: T[]; touched: Set<string> },
) {
  const index = (rows: T[]) => new Map(rows.map((row) => [row.id, row]));
  const now = index(latest),
    want = index(target);
  const after = committed && index(committed.values);
  const changes: { id: string; before?: T; value?: T }[] = [];
  for (const id of committed?.touched ??
    new Set([...now.keys(), ...want.keys()])) {
    const before = now.get(id),
      value = want.get(id);
    if (equal(before, value) || (after && equal(value, after.get(id))))
      continue;
    if (after && !equal(before, after.get(id))) throw new HistoryConflict(id);
    changes.push({ id, ...(before && { before }), ...(value && { value }) });
  }
  return changes;
}

// A move that was cancelled inside the same Commit has no inverse. Compare
// relative order among surviving IDs so insertions never count as moves.
function crossedRules(before: Rule[], after: Rule[]) {
  const positions = new Map(before.map((rule, i) => [rule.id, i]));
  const common = after.flatMap((rule) => {
    const position = positions.get(rule.id);
    return position === undefined ? [] : [{ id: rule.id, position }];
  });
  const crossed = new Set<string>();
  let max = -1;
  for (const { id, position } of common) {
    if (position < max) crossed.add(id);
    max = Math.max(max, position);
  }
  let min = Infinity;
  for (const { id, position } of common.reverse()) {
    if (position > min) crossed.add(id);
    min = Math.min(min, position);
  }
  return crossed;
}

export function historyRules(
  latest: Rule[],
  target: Rule[],
  committed?: { values: Rule[]; touched: Set<string>; placements: Set<string> },
) {
  const operations: Operation[] = [];
  const changes = valueChanges(latest, target, committed);
  const current = new Map(latest.map((r) => [r.id, r]));
  for (const { id, before, value } of changes) {
    if (!before) continue;
    operations.push({
      verb: value ? "edit" : "delete",
      value: value ?? before,
      previous_id: null,
      next_id: null,
    });
    if (value) current.set(id, value);
    else current.delete(id);
  }
  // Walk the target order once. Relink only restored or explicitly moved
  // Rules; intervening Commits keep the order of every other surviving Rule.
  const prev = new Map<string, string | null>(),
    next = new Map<string | null, string | null>();
  let anchor: string | null = null;
  for (const { id } of latest) {
    if (!current.has(id)) continue;
    prev.set(id, anchor);
    next.set(anchor, id);
    anchor = id;
  }
  const created = new Set(changes.filter((c) => !c.before).map((c) => c.id));
  const moved = committed && crossedRules(target, committed.values);
  const outstanding = committed && crossedRules(target, latest);
  anchor = null;
  for (const rule of target) {
    const id = rule.id;
    const existing = current.get(id);
    if (!existing && !created.has(id)) continue;
    if (
      !existing ||
      ((!committed ||
        (committed.placements.has(id) &&
          moved?.has(id) &&
          outstanding?.has(id))) &&
        prev.get(id) !== anchor)
    ) {
      if (existing) {
        const previous = prev.get(id) ?? null,
          following = next.get(id) ?? null;
        next.set(previous, following);
        if (following !== null) prev.set(following, previous);
      }
      const following = next.get(anchor) ?? null;
      next.set(anchor, id);
      next.set(id, following);
      prev.set(id, anchor);
      if (following !== null) prev.set(following, id);
      operations.push({
        verb: existing ? "move" : "create",
        value: existing ?? rule,
        previous_id: anchor,
        next_id: following,
      });
    }
    anchor = id;
  }
  return operations;
}
