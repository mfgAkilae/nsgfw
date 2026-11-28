import type { RuleBase } from "@nsgfw/model";
import { addressRange, coveredBy } from "../prefixes.js";
import { portRanges } from "../packing.js";
import { placementTargets } from "../targets.js";
import type { PackedRule, PlacementInventory, ServiceMatch } from "../types.js";
import { isPrefix } from "./addresses.js";

function conjunction(x: string, y: string): string[] {
  if (x === "*" || x === y) return [y];
  if (y === "*") return [x];
  if (!isPrefix(x) || !isPrefix(y)) return [x, y];
  const left = addressRange(x),
    right = addressRange(y);
  if (coveredBy(left, [right])) return [x];
  if (coveredBy(right, [left])) return [y];
  return [];
}
function addresses(a: readonly string[], b: readonly string[]) {
  return a.flatMap((x) =>
    b.flatMap((y) => {
      const values = conjunction(x, y);
      return values.length ? [values] : [];
    }),
  );
}
type Row = Pick<
  PackedRule,
  "source" | "destination" | "protocol" | "destinationPorts"
>;
export function intersectRows(
  a: Row,
  b: Row,
  own: readonly string[],
  inbound: boolean,
) {
  if (a.protocol !== "*" && b.protocol !== "*" && a.protocol !== b.protocol)
    return;
  const services: ServiceMatch[] = [];
  for (const x of portRanges(a.destinationPorts))
    for (const y of portRanges(b.destinationPorts)) {
      const from = Math.max(x.from, y.from),
        to = Math.min(x.to, y.to);
      if (from <= to)
        services.push({
          protocol: a.protocol === "*" ? b.protocol : a.protocol,
          destinationPorts: from === 0 && to === 65535 ? "*" : { from, to },
        });
    }
  if (!services.length) return;
  function clip(values: string[][]) {
    return values.flatMap((term) => {
      const prefix = term.find(isPrefix) ?? "*";
      const tags = term.filter((value) => value !== "*" && !isPrefix(value));
      return addresses([prefix], own).map((match) => [...match, ...tags]);
    });
  }
  const src = addresses(a.source, b.source),
    dst = addresses(a.destination, b.destination);
  const source = inbound ? src : clip(src),
    destination = inbound ? clip(dst) : dst;
  const compatible = (x: string[], y: string[]) => {
    const sx = x.find(isPrefix),
      dy = y.find(isPrefix);
    return !sx || !dy || sx.includes(":") === dy.includes(":");
  };
  const sources = source.filter((s) =>
    destination.some((d) => compatible(s, d)),
  );
  if (sources.length)
    return {
      source: sources,
      destination: destination.filter((d) =>
        sources.some((s) => compatible(s, d)),
      ),
      services,
    };
}

/** Allows before all denies maximizes outbound rows retained by Step 5.
 * Every row that can compete under any merge order appears here. */
export function placementOverlap(
  base: RuleBase,
  inventory: PlacementInventory,
  zonePrefixes: ReadonlyMap<string, string[]>,
) {
  const sorted = {
    ...base,
    rules: [
      ...base.rules.filter((r) => r.action === "allow"),
      ...base.rules.filter((r) => r.action === "deny"),
    ],
  };
  const index = new Map<string, Map<number, PackedRule[]>>();
  const scopes: { own: string[]; inbound: boolean }[] = [];
  for (const target of placementTargets(sorted, inventory).targets) {
    const own = zonePrefixes.get(target.fixed.zoneId);
    if (!own) throw new RangeError("Missing Zone prefixes");
    for (const direction of ["inbound", "outbound"] as const) {
      const scope = scopes.length;
      scopes.push({ own, inbound: direction === "inbound" });
      for (const row of target[direction]) {
        const id = row.origin.ruleId;
        const byScope = index.get(id) ?? new Map<number, PackedRule[]>();
        const rows = byScope.get(scope) ?? [];
        rows.push(row);
        byScope.set(scope, rows);
        index.set(id, byScope);
      }
    }
  }
  return (left: string, right: string) => {
    for (const [scope, rows] of index.get(left) ?? []) {
      const facts = scopes[scope];
      if (!facts) continue;
      for (const a of rows)
        for (const b of index.get(right)?.get(scope) ?? []) {
          const overlap = intersectRows(a, b, facts.own, facts.inbound);
          if (overlap) return overlap;
        }
    }
  };
}
