import type { Rule } from "@nsgfw/model";
import type { resolveCoverage } from "../coverage.js";
import { intersection } from "./intersection.js";
import type { ImportNote } from "./types.js";

type Dependencies = Map<Rule, Rule[]>;

/** Visit prerequisites on demand, so an existing Rule only waits for the
 * imported Rules it actually needs. Use a stack for long Rule bases. */
function order(lists: Rule[][], cross: Dependencies) {
  const previous = new Map<Rule, Rule>();
  for (const list of lists) {
    let prior: Rule | undefined;
    for (const rule of list) {
      if (prior) previous.set(rule, prior);
      prior = rule;
    }
  }
  const dependencies = (r: Rule) => {
    const p = previous.get(r);
    return [...(p ? [p] : []), ...(cross.get(r) ?? [])];
  };
  const sorted: Rule[] = [];
  const done = new Set<Rule>();
  const active = new Map<Rule, number>();
  for (const root of lists.flat()) {
    if (done.has(root)) continue;
    const stack = [{ r: root, deps: dependencies(root), next: 0 }];
    active.set(root, 0);
    for (let frame = stack.at(-1); frame; frame = stack.at(-1)) {
      const before = frame.deps[frame.next++];
      if (!before) {
        sorted.push(frame.r);
        done.add(frame.r);
        active.delete(frame.r);
        stack.pop();
      } else if (!done.has(before)) {
        const start = active.get(before);
        if (start !== undefined)
          return { cycle: new Set(stack.slice(start).map((f) => f.r)) };
        active.set(before, stack.length);
        stack.push({ r: before, deps: dependencies(before), next: 0 });
      }
    }
  }
  return { sorted, dependencies };
}

function outsideFolders(
  sorted: Rule[],
  dependencies: (r: Rule) => Rule[],
  folders: ReadonlyMap<string, string>,
  existing: Set<Rule>,
  notes: ImportNote[],
) {
  // Within a Folder, lift prerequisites before its first Rule whenever all
  // of their own prerequisites can go there too.

  for (let i = 0; i < sorted.length; i++) {
    const first = sorted[i];
    const folder = first && folders.get(first.id);
    if (!folder) continue;
    const start = i;
    let end = i;
    let lastMember = i;
    while (++end < sorted.length) {
      const rule = sorted[end];
      if (!rule) break;
      if (existing.has(rule)) {
        if (folders.get(rule.id) !== folder) break;
        lastMember = end;
      }
    }
    const inside = new Set<Rule>();
    const before: Rule[] = [];
    for (const rule of sorted.slice(start, lastMember + 1)) {
      if (existing.has(rule)) inside.add(rule);
      else if (dependencies(rule).some((r) => inside.has(r))) {
        inside.add(rule);
        notes.push({
          severity: "info",
          code: "insideFolder",
          ruleId: rule.id,
          folderId: folder,
        });
      } else before.push(rule);
    }
    sorted.splice(start, lastMember - start + 1, ...before, ...inside);
    i = lastMember;
  }
  return sorted;
}

export function mergeRules(
  existing: Rule[],
  imported: Rule[][],
  coverage: ReturnType<typeof resolveCoverage>,
  notes: ImportNote[],
  folders?: ReadonlyMap<string, string>,
) {
  const lists = [existing, ...imported];
  const cross: Dependencies = new Map();
  const matches = new Map(
    lists
      .flat()
      .filter((r) => r.enabled)
      .map((r) => [r, coverage.match(r)]),
  );
  function match(rule: Rule) {
    const value = matches.get(rule);
    if (!value) throw new Error("Missing Import match: " + rule.id);
    return value;
  }
  const earlier: Record<Rule["action"], Rule[]> = { allow: [], deny: [] };
  for (const list of lists) {
    const enabled = list.filter((rule) => rule.enabled);
    for (const rule of enabled) {
      const opposite = rule.action === "allow" ? earlier.deny : earlier.allow;
      for (const other of opposite) {
        if (!intersection(match(rule), match(other))) continue;
        const [allow, deny] =
          rule.action === "allow" ? [rule, other] : [other, rule];
        const deps = cross.get(allow) ?? [];
        deps.push(deny);
        cross.set(allow, deps);
      }
    }
    for (const rule of enabled) earlier[rule.action].push(rule);
  }
  for (;;) {
    const result = order(lists, cross);
    if (result.sorted)
      return folders?.size
        ? outsideFolders(
            result.sorted,
            result.dependencies,
            folders,
            new Set(existing),
            notes,
          )
        : result.sorted;
    // Cross-list edges point deny -> allow. Every cycle must traverse an
    // imported allow -> deny edge (the existing list alone cannot cycle).
    // Swap one adjacent pair on that path. Each swap permanently reduces
    // the number of allow-before-deny pairs, and can only close traffic.
    let swapped = false;
    for (const list of imported) {
      const index = list.findIndex((deny, i) => {
        const allow = list[i - 1];
        return (
          deny.action === "deny" &&
          allow?.action === "allow" &&
          result.cycle.has(deny) &&
          result.cycle.has(allow)
        );
      });
      const allow = list[index - 1];
      const deny = list[index];
      if (!allow || !deny) continue;
      list.splice(index - 1, 2, deny, allow);
      const flow = intersection(match(allow), match(deny));
      if (flow)
        notes.push({
          severity: "warning",
          code: "cycleClosure",
          denyRuleId: deny.id,
          allowRuleId: allow.id,
          intersection: flow,
        });
      swapped = true;
      break;
    }
    if (!swapped)
      throw new Error("Import constraints have no restrictive cycle break");
  }
}
