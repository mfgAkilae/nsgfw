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
  optionalConflict?: (
    current: T | undefined,
    wanted: T | undefined,
    published: T | undefined,
  ) => boolean,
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
    if (after && !equal(before, after.get(id))) {
      if (optionalConflict?.(before, value, after.get(id))) continue;
      throw new HistoryConflict(id);
    }
    changes.push({ id, ...(before && { before }), ...(value && { value }) });
  }
  return changes;
}

// Start with today's relative order. Reverse a pair only if the selected
// Commit crossed it and it is still crossed today. Each reversal transfers
// one predecessor from one Rule to the other. Duplicate final ranks mean the
// required pair orders form a cycle, so no order can preserve both edits.
function revertOrder(
  latest: Rule[],
  parent: Rule[],
  published: Rule[],
  placements: Set<string>,
) {
  if (!placements.size) return latest;
  const index = (rules: Rule[]) => new Map(rules.map((r, i) => [r.id, i]));
  const before = index(parent);
  const after = index(published);
  const current = index(latest);
  // With no intervening reorder or insertion the inverse is the parent order.
  const surviving = published.filter((r) => current.has(r.id));
  if (latest.every((r, i) => surviving[i]?.id === r.id))
    return parent.filter((r) => current.has(r.id));

  const rows = latest.map((rule, index) => ({
    rule,
    index,
    rank: index,
    before: before.get(rule.id),
    after: after.get(rule.id),
    moved: placements.has(rule.id),
  }));
  for (const row of rows) {
    if (!row.moved || row.before === undefined || row.after === undefined)
      continue;
    for (const other of rows) {
      if (
        row === other ||
        (other.moved && other.index < row.index) ||
        other.before === undefined ||
        other.after === undefined
      )
        continue;
      const originallyFirst = row.before < other.before;
      const publishedFirst = row.after < other.after;
      const currentlyFirst = row.index < other.index;
      if (
        originallyFirst === publishedFirst ||
        originallyFirst === currentlyFirst
      )
        continue;
      const delta = originallyFirst ? -1 : 1;
      row.rank += delta;
      other.rank -= delta;
    }
  }
  const ordered: Rule[] = [];
  for (const { rank, rule } of rows) {
    if (ordered[rank]) throw new HistoryConflict(rule.id);
    ordered[rank] = rule;
  }
  return ordered;
}

/** The Rules a Restore leaves in place: as many as possible that the person
 * cannot read, since the draft must not move those. Then as many as possible
 * that keep their Folder: a Rule that changes it needs a move to record that,
 * or Rebase would lose the change. Then as many of the others as possible. */
function rulesInPlace(
  latest: Rule[],
  target: Rule[],
  readable: (rule: Rule) => boolean,
  keepsFolder: (rule: Rule) => boolean,
) {
  const tier = latest.length + 1;
  const positions = new Map(latest.map((rule, index) => [rule.id, index]));
  // The heaviest increasing run of positions. `best` is a Fenwick tree with the
  // heaviest run that ends at or before a position.
  type Run = { weight: number; id: string; previous: Run | undefined };
  const best: (Run | undefined)[] = [];
  let heaviest: Run | undefined;
  for (const rule of target) {
    const position = positions.get(rule.id);
    if (position === undefined) continue;
    let previous: Run | undefined;
    for (let i = position; i > 0; i -= i & -i) {
      const run = best[i];
      if (run && run.weight > (previous?.weight ?? 0)) previous = run;
    }
    const run = {
      weight:
        (previous?.weight ?? 0) +
        (!readable(rule) ? tier * tier : keepsFolder(rule) ? tier : 1),
      id: rule.id,
      previous,
    };
    for (let i = position + 1; i <= latest.length; i += i & -i)
      if (run.weight > (best[i]?.weight ?? 0)) best[i] = run;
    if (run.weight > (heaviest?.weight ?? 0)) heaviest = run;
  }
  const kept = new Set<string>();
  for (let run = heaviest; run; run = run.previous) kept.add(run.id);
  return kept;
}

export function historyRules(
  latest: Rule[],
  target: Rule[],
  committed?: { values: Rule[]; touched: Set<string>; placements: Set<string> },
  readable: (rule: Rule) => boolean = () => true,
  keepsFolder: (rule: Rule) => boolean = () => true,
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
  // Walk the target order once. Relink only restored, explicitly moved or, for
  // a Restore, misplaced Rules; every other surviving Rule keeps its place.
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
  let order = target;
  if (committed) {
    order = revertOrder(
      latest.filter((r) => current.has(r.id)),
      target,
      committed.values,
      committed.placements,
    );
    // Reinsert deleted Rules after their nearest surviving parent neighbour.
    const insertions = new Map<string | null, Rule[]>();
    let preceding: string | null = null;
    for (const rule of target) {
      if (current.has(rule.id)) preceding = rule.id;
      else if (created.has(rule.id)) {
        const group = insertions.get(preceding) ?? [];
        group.push(rule);
        insertions.set(preceding, group);
      }
    }
    if (insertions.size)
      order = [
        ...(insertions.get(null) ?? []),
        ...order.flatMap((r) => [r, ...(insertions.get(r.id) ?? [])]),
      ];
  }
  const inPlace = committed
    ? undefined
    : rulesInPlace(latest, target, readable, keepsFolder);
  anchor = null;
  for (const rule of order) {
    const id = rule.id;
    const existing = current.get(id);
    if (
      !existing ||
      (inPlace
        ? !inPlace.has(id)
        : committed?.placements.has(id) && prev.get(id) !== anchor)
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
