import type { Rule, RuleBase } from "@nsgfw/model";
import { usersOfObjects } from "./edit-audit-scopes.js";
import { ruleOperation, type Operation } from "./rule-operations.js";

export function planZoneRemoval(
  base: Pick<RuleBase, "addresses" | "serviceGroups">,
  rules: Rule[],
  id: string,
) {
  const groups = base.addresses.flatMap((group) =>
    group.kind === "addressGroup" && group.members.includes(id)
      ? [{ ...group, members: group.members.filter((member) => member !== id) }]
      : [],
  );
  const usedBy = usersOfObjects(base, rules, [id]);
  const operations: Operation[] = [];
  const deleted = new Set<string>();
  for (const [index, rule] of rules.entries()) {
    if (!rule.source.includes(id) && !rule.destination.includes(id)) continue;
    const source = rule.source.filter((ref) => ref !== id);
    const destination = rule.destination.filter((ref) => ref !== id);
    if (!source.length || !destination.length) {
      deleted.add(rule.id);
      operations.push(
        ruleOperation("delete", rule, rules[index - 1], rules[index + 1]),
      );
    } else {
      operations.push(ruleOperation("edit", { ...rule, source, destination }));
    }
  }
  return {
    groups,
    operations,
    usedBy,
    references: usedBy.map(({ id, name }) => ({
      id,
      name,
      deleted: deleted.has(id),
    })),
  };
}
