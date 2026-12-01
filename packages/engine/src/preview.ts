import { managedAsgs, objectWorkloads } from "./managed-asg.js";
import { isDeepStrictEqual as equal } from "node:util";
import type { PolicyRow, PlanPolicy } from "./flow-space.js";
import type { RuleBase } from "@nsgfw/model";
import type { Direction, ManagedNsg } from "./types.js";

type Change<T> =
  | { kind: "added"; after: T }
  | { kind: "removed"; before: T }
  | { kind: "changed"; before: T; after: T };

export interface LocatedRule {
  direction: Direction;
  rule: PolicyRow;
}

export type RuleChange =
  | Change<LocatedRule>
  | { kind: "renumbered"; before: LocatedRule; after: LocatedRule };

function located(nsg?: PlanPolicy) {
  const entries = new Map<string, LocatedRule>();
  for (const direction of ["inbound", "outbound"] as const)
    for (const rule of nsg?.[direction] ?? [])
      entries.set(rule.name.toLowerCase(), { direction, rule });
  return entries;
}

export function ruleDiff(before?: PlanPolicy, after?: PlanPolicy) {
  const left = located(before);
  const right = located(after);
  const changes: RuleChange[] = [];
  for (const id of new Set([...left.keys(), ...right.keys()])) {
    const a = left.get(id);
    const b = right.get(id);
    if (a && b) {
      if (equal(a, b)) continue;
      const kind =
        a.rule.priority !== b.rule.priority &&
        equal({ ...a, rule: { ...a.rule, priority: b.rule.priority } }, b)
          ? "renumbered"
          : "changed";
      changes.push({ kind, before: a, after: b });
    } else if (b) changes.push({ kind: "added", after: b });
    else if (a) changes.push({ kind: "removed", before: a });
  }
  return changes;
}

export interface Association {
  subnetId: string;
  managedNsgId: string;
}

function associations({ base, nsgs }: TargetVersion) {
  const links = new Map(
    base.zones.map(({ subnetId, managedNsgId }) => [
      subnetId.toLowerCase(),
      { subnetId, managedNsgId },
    ]),
  );
  for (const { managedNsgId, retiredSubnet } of nsgs)
    if (retiredSubnet)
      links.set(retiredSubnet.id.toLowerCase(), {
        subnetId: retiredSubnet.id,
        managedNsgId,
      });
  return links;
}

interface TargetVersion {
  base: RuleBase;
  nsgs: readonly ManagedNsg[];
}

/** Diff the Managed resources in two Versions, including all children of added/removed NSGs. */
export function previewResources(before: TargetVersion, after: TargetVersion) {
  const left = new Map(
    before.nsgs.map((n) => [n.managedNsgId.toLowerCase(), n]),
  );
  const right = new Map(
    after.nsgs.map((n) => [n.managedNsgId.toLowerCase(), n]),
  );
  const nsgs: {
    managedNsgId: string;
    kind: "added" | "removed" | "changed";
    rules: RuleChange[];
  }[] = [];
  for (const id of new Set([...left.keys(), ...right.keys()])) {
    const a = left.get(id);
    const b = right.get(id);
    if (a === b) continue;
    const rules = ruleDiff(a, b);
    if (!a && b)
      nsgs.push({ managedNsgId: b.managedNsgId, kind: "added", rules });
    else if (a && !b)
      nsgs.push({ managedNsgId: a.managedNsgId, kind: "removed", rules });
    else if (b && rules.length)
      nsgs.push({ managedNsgId: b.managedNsgId, kind: "changed", rules });
  }
  const oldLinks = associations(before);
  const newLinks = associations(after);
  const links: Change<Association>[] = [];
  for (const id of new Set([...oldLinks.keys(), ...newLinks.keys()])) {
    const a = oldLinks.get(id);
    const b = newLinks.get(id);
    if (a && b) {
      if (a.managedNsgId.toLowerCase() !== b.managedNsgId.toLowerCase())
        links.push({ kind: "changed", before: a, after: b });
    } else if (b) links.push({ kind: "added", after: b });
    else if (a) links.push({ kind: "removed", before: a });
  }
  function diff<T>(previous: Map<string, T>, target: Map<string, T>) {
    const changes: Change<T>[] = [];
    for (const id of new Set([...previous.keys(), ...target.keys()])) {
      const a = previous.get(id),
        b = target.get(id);
      if (equal(a, b)) continue;
      if (a && b) changes.push({ kind: "changed", before: a, after: b });
      else if (b) changes.push({ kind: "added", after: b });
      else if (a) changes.push({ kind: "removed", before: a });
    }
    return changes;
  }
  const endpoints = (base: RuleBase) =>
    new Map(
      [...objectWorkloads(base.addresses)].filter(
        ([, w]) => w.member.kind === "privateEndpoint",
      ),
    );
  const changes = diff(
    managedAsgs(before.base.addresses),
    managedAsgs(after.base.addresses),
  );
  const privateEndpoints = diff(endpoints(before.base), endpoints(after.base));
  return {
    nsgs,
    associations: links,
    ...(changes.length && { managedAsgs: changes }),
    ...(privateEndpoints.length && { privateEndpoints }),
  };
}
