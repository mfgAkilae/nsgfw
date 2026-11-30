import ipaddr from "ipaddr.js";
import { addressUnion, type AddressRange } from "./prefixes.js";
import { portRanges } from "./packing.js";
import { azureDefaults } from "./evaluate.js";
import type { Direction, PartitionKey, ServiceMatch } from "./types.js";

export interface PolicyRow extends ServiceMatch {
  name: string;
  priority: number;
  access: "allow" | "deny";
  source: readonly string[];
  destination: readonly string[];
  origin?: import("./evaluate.js").EvaluationRow["origin"];
  sourcePorts?: ServiceMatch["destinationPorts"];
  sourcePartition?: PartitionKey;
  destinationPartition?: PartitionKey;
}
export interface PlanPolicy {
  managedNsgId: string;
  inbound: readonly PolicyRow[];
  outbound: readonly PolicyRow[];
}
type Span = Pick<AddressRange, "first" | "last">;
type Family = AddressRange["family"];
const axes = [
  "source",
  "destination",
  "sourcePort",
  "destinationPort",
] as const;
type Axis = (typeof axes)[number];
type Endpoint = "source" | "destination";
const protocols = ["Tcp", "Udp", "Icmp", "Esp", "Ah", "Other"] as const;
type Protocol = (typeof protocols)[number];
type Terms = ReadonlyMap<string, boolean>;
export interface Box extends Record<Axis, readonly Span[]> {
  protocol: Protocol;
  family: Family;
  terms: Terms;
}
export interface PolicyDelta {
  box: Box;
  access: PolicyRow["access"];
}
export interface PolicyFacts {
  /** Include traffic from Azure Load Balancer when proving whole-policy equivalence. */
  includeLoadBalancer?: boolean;
  local: readonly AddressRange[];
  /** Complete IPv4 memberships at the step being planned. */
  asgs?: ReadonlyMap<string, readonly string[]>;
}

const span = (first: bigint, last: bigint): Span => ({ first, last });
const allPorts = [span(0n, 65535n)];
const all = {
  ipv4: [span(0n, (1n << 32n) - 1n)],
  ipv6: [span(0n, (1n << 128n) - 1n)],
};
const noTerms: Terms = new Map();

// Both inputs are sorted, disjoint unions. Each dimension can keep a union
// instead of expanding an augmented rule to a Cartesian product of prefixes.
function intersect(a: readonly Span[], b: readonly Span[]) {
  const result: Span[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const x = a[i];
    const y = b[j];
    if (!x || !y) break;
    const first = x.first > y.first ? x.first : y.first;
    const last = x.last < y.last ? x.last : y.last;
    if (first <= last) result.push(span(first, last));
    if (x.last <= y.last) i++;
    if (y.last <= x.last) j++;
  }
  return result;
}
function minus(a: readonly Span[], b: readonly Span[]) {
  const result: Span[] = [];
  let i = 0;
  for (const x of a) {
    let at = x.first;
    while (i < b.length && (b[i]?.last ?? at) < at) i++;
    for (let j = i; j < b.length; j++) {
      const y = b[j];
      if (!y || y.first > x.last) break;
      if (y.first > at) result.push(span(at, y.first - 1n));
      if (y.last >= at) at = y.last + 1n;
      if (at > x.last) break;
    }
    if (at <= x.last) result.push(span(at, x.last));
  }
  return result;
}

export function intersection(a: Box, b: Box): Box | undefined {
  if (a.family !== b.family || a.protocol !== b.protocol) return;
  const box = { ...a };
  for (const key of axes) {
    const overlap = intersect(a[key], b[key]);
    if (!overlap.length) return;
    box[key] = overlap;
  }
  if (b.terms.size) {
    const combined = new Map(a.terms);
    for (const [k, v] of b.terms) {
      if (combined.has(k) && combined.get(k) !== v) return;
      combined.set(k, v);
    }
    box.terms = combined;
  }
  return box;
}

// Remove an intersection by peeling off disjoint slabs, then negating
// each additional tag condition under the preceding conditions.
function remainder(box: Box, hit: Box): Box[] {
  const result: Box[] = [];
  const core = { ...box };
  for (const key of axes) {
    const outside = minus(core[key], hit[key]);
    if (outside.length) result.push({ ...core, [key]: outside });
    core[key] = hit[key];
  }
  const terms = new Map(core.terms);
  for (const [key, value] of hit.terms) {
    if (terms.has(key)) continue;
    result.push({ ...core, terms: new Map(terms).set(key, !value) });
    terms.set(key, value);
  }
  return result;
}

function portSpans(ports: ServiceMatch["destinationPorts"]) {
  const result: Span[] = [];
  for (const p of [...portRanges(ports)].sort((a, b) => a.from - b.from)) {
    const last = result.at(-1);
    if (last && BigInt(p.from) <= last.last + 1n) {
      if (BigInt(p.to) > last.last) last.last = BigInt(p.to);
    } else result.push(span(BigInt(p.from), BigInt(p.to)));
  }
  return result;
}

function unionSpans(spans: Span[]) {
  const result: Span[] = [];
  for (const s of spans.sort((a, b) =>
    a.first < b.first ? -1 : a.first > b.first ? 1 : 0,
  )) {
    const last = result.at(-1);
    if (!last || s.first > last.last + 1n) result.push({ ...s });
    else if (s.last > last.last) last.last = s.last;
  }
  return result;
}
interface AddressCase {
  ranges: readonly Span[];
  term?: string;
}
function addressCases(
  values: readonly string[],
  partition: PartitionKey | undefined,
  axis: Endpoint,
  nsg: string,
  family: Family,
  facts: PolicyFacts,
): AddressCase[] {
  if (partition?.[0] === "asg") {
    if (family === "ipv6") return [];
    const addresses = values.flatMap((id) => {
      const ips = facts.asgs?.get(id.toLowerCase());
      if (!ips) throw new Error("Missing ASG membership for " + id);
      return ips;
    });
    return [
      { ranges: addressUnion(addresses).filter((r) => r.family === family) },
    ];
  }
  if (values.includes("*")) return [{ ranges: all[family] }];
  const literals: string[] = [];
  const result: AddressCase[] = [];
  for (const value of values) {
    if (value.includes("/") || ipaddr.isValid(value)) {
      literals.push(value);
      continue;
    }
    const tag = value.toLowerCase();
    // Only traffic between Zone endpoints contributes to Crossing flows.
    if (tag === "azureloadbalancer" && !facts.includeLoadBalancer) continue;
    const term = JSON.stringify([nsg.toLowerCase(), axis, tag]);
    if (tag === "virtualnetwork" || tag === "internet") {
      const known = facts.local.filter((r) => r.family === family);
      if (tag === "virtualnetwork") result.push({ ranges: known });
      result.push({ ranges: minus(all[family], known), term });
    } else result.push({ ranges: all[family], term });
  }
  if (literals.length)
    result.push({
      ranges: addressUnion(literals).filter((r) => r.family === family),
    });
  return result.filter((c) => c.ranges.length);
}

function ruleBoxes(
  row: PolicyRow,
  nsg: string,
  universe: Box,
  facts: PolicyFacts,
): Box[] {
  if (row.protocol !== "*" && row.protocol !== universe.protocol) return [];
  const boxes: Box[] = [];
  const sources = addressCases(
    row.source,
    row.sourcePartition,
    "source",
    nsg,
    universe.family,
    facts,
  );
  const destinations = addressCases(
    row.destination,
    row.destinationPartition,
    "destination",
    nsg,
    universe.family,
    facts,
  );
  const sourcePort = portSpans(row.sourcePorts ?? "*");
  const destinationPort = portSpans(row.destinationPorts);
  for (const src of sources)
    for (const dst of destinations) {
      const terms = new Map<string, boolean>();
      if (src.term) terms.set(src.term, true);
      if (dst.term) terms.set(dst.term, true);
      boxes.push({
        ...universe,
        source: src.ranges,
        destination: dst.ranges,
        sourcePort,
        destinationPort,
        terms,
      });
    }
  return boxes;
}

// First-match partition of the whole Zone side. A later rule never sees
// packets consumed by an earlier rule, including symbolically matched tags.
function decisions(
  policy: PlanPolicy | null,
  rows: readonly PolicyRow[],
  universe: Box,
  facts: PolicyFacts,
) {
  if (!policy) return [{ box: universe, access: "allow" as const }];
  const result: PolicyDelta[] = [];
  let pending = [universe];
  for (const row of rows) {
    if (!pending.length) break;
    for (const match of ruleBoxes(row, policy.managedNsgId, universe, facts)) {
      const rest = [];
      for (const box of pending) {
        const hit = intersection(box, match);
        if (hit) {
          result.push({ box: hit, access: row.access });
          rest.push(...remainder(box, hit));
        } else rest.push(box);
      }
      pending = rest;
    }
  }
  return result;
}

function ordered(policy: PlanPolicy | null, direction: Direction): PolicyRow[] {
  return policy
    ? [...policy[direction], ...azureDefaults[direction]].sort(
        (a, b) => a.priority - b.priority,
      )
    : [];
}
function matchKey(r: PolicyRow) {
  return JSON.stringify([
    r.access,
    r.protocol,
    r.source,
    r.destination,
    r.sourcePartition?.[0] === "asg",
    r.destinationPartition?.[0] === "asg",
    r.sourcePorts ?? "*",
    r.destinationPorts,
  ]);
}

// Outside the changed rows the two first-match lists are identical. Clip
// the search to their joint footprint before partitioning either policy.
function changedRows(old: readonly PolicyRow[], next: readonly PolicyRow[]) {
  const a = old.map(matchKey);
  const b = next.map(matchKey);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let i = a.length;
  let j = b.length;
  while (i > start && j > start && a[i - 1] === b[j - 1]) {
    i--;
    j--;
  }
  return [...old.slice(start, i), ...next.slice(start, j)];
}
function changedFootprint(
  rows: readonly PolicyRow[],
  owner: string,
  scope: Box,
  facts: PolicyFacts,
) {
  const boxes = rows.flatMap((r) => ruleBoxes(r, owner, scope, facts));
  const bounds = { ...scope };
  for (const axis of axes) {
    bounds[axis] = intersect(
      scope[axis],
      unionSpans(boxes.flatMap((b) => b[axis])),
    );
    if (!bounds[axis].length) return;
  }
  return bounds;
}

export function policyDeltas(
  before: PlanPolicy | null,
  after: PlanPolicy | null,
  direction: Direction,
  prefixes: readonly string[],
  facts: PolicyFacts,
  bypass: readonly string[],
): PolicyDelta[] {
  const result: PolicyDelta[] = [];
  if (before === after) return result;
  const oldRows = ordered(before, direction);
  const newRows = ordered(after, direction);
  const shared =
    before &&
    after &&
    before.managedNsgId.toLowerCase() === after.managedNsgId.toLowerCase();
  const changed = shared ? changedRows(oldRows, newRows) : undefined;
  if (changed?.length === 0) return result;
  const own = addressUnion(prefixes);
  const excluded = addressUnion(bypass);
  for (const family of ["ipv4", "ipv6"] as const) {
    const scope = minus(
      own.filter((r) => r.family === family),
      excluded.filter((r) => r.family === family),
    );
    if (!scope.length) continue;
    for (const protocol of protocols) {
      const universe = {
        family,
        protocol,
        source: direction === "outbound" ? scope : all[family],
        destination: direction === "inbound" ? scope : all[family],
        sourcePort: allPorts,
        destinationPort: allPorts,
        terms: noTerms,
      };
      const area =
        changed && before
          ? changedFootprint(changed, before.managedNsgId, universe, facts)
          : universe;
      if (!area) continue;
      const previous = decisions(before, oldRows, area, facts);
      const target = decisions(after, newRows, area, facts);
      for (const a of previous)
        for (const b of target) {
          if (a.access === b.access) continue;
          const hit = intersection(a.box, b.box);
          if (hit) result.push({ box: hit, access: b.access });
        }
    }
  }
  return result;
}

export interface FlowSide {
  policy: PlanPolicy | null;
  facts: PolicyFacts;
}
export interface FlowSides {
  outbound: FlowSide;
  inbound: FlowSide;
}
type Ranges = readonly Pick<AddressRange, "first" | "last">[];
export const allIpv4: Ranges = all.ipv4;
export function ipv4Minus(a: Ranges, b: Ranges) {
  return minus(a, b);
}
export function ipv4Overlaps(a: Ranges, b: Ranges) {
  return intersect(unionSpans([...a]), unionSpans([...b])).length > 0;
}

function ipv4Universes(source: Ranges, destination: Ranges) {
  if (!source.length || !destination.length) return [];
  return protocols.map((protocol): Box => ({
    family: "ipv4",
    protocol,
    source,
    destination,
    sourcePort: allPorts,
    destinationPort: allPorts,
    terms: noTerms,
  }));
}
function sideDecisions(s: FlowSide, direction: Direction, universe: Box) {
  return decisions(s.policy, ordered(s.policy, direction), universe, s.facts);
}

/** The IPv4 boxes one NSG side allows in the candidate and denies in the reference. */
export function sideOpenings(
  candidate: FlowSide,
  reference: FlowSide,
  direction: Direction,
  source: Ranges,
  destination: Ranges,
) {
  const result: Box[] = [];
  for (const universe of ipv4Universes(source, destination)) {
    const denied = sideDecisions(reference, direction, universe).filter(
      (d) => d.access === "deny",
    );
    if (!denied.length) continue;
    for (const a of sideDecisions(candidate, direction, universe))
      if (a.access === "allow")
        for (const d of denied) {
          const hit = intersection(a.box, d.box);
          if (hit) result.push(hit);
        }
  }
  return result;
}

/** ADR 0024. A flow passes the source's outbound and the destination's
 * inbound side. Find an IPv4 flow between the two address sets that the
 * candidate state allows and the reference denies. */
export function openedFlow(
  source: Ranges,
  destination: Ranges,
  candidate: FlowSides,
  reference: FlowSides,
): Box | undefined {
  for (const universe of ipv4Universes(source, destination)) {
    const allowed = (s: FlowSide, direction: Direction) =>
      sideDecisions(s, direction, universe).filter((d) => d.access === "allow");
    const outbound = allowed(candidate.outbound, "outbound");
    if (!outbound.length) continue;
    const inbound = allowed(candidate.inbound, "inbound");
    if (!inbound.length) continue;
    const denied = [
      ...sideDecisions(reference.outbound, "outbound", universe),
      ...sideDecisions(reference.inbound, "inbound", universe),
    ].filter((d) => d.access === "deny");
    for (const a of outbound)
      for (const b of inbound) {
        const both = intersection(a.box, b.box);
        if (!both) continue;
        for (const d of denied) {
          const hit = intersection(both, d.box);
          if (hit) return hit;
        }
      }
  }
}

export interface CrossingWitness {
  source: string;
  destination: string;
  protocol: Protocol;
  sourcePort: number;
  destinationPort: number;
  tags: { nsgId: string; endpoint: Endpoint; tag: string; inside: boolean }[];
}

// Pick a witness only after the exact intersection. The same address has
// one membership per tag and NSG, even when present on both packet axes.
export function witness(box: Box): CrossingWitness | undefined {
  const tags = [...box.terms].map(([key, inside]) => {
    const [nsgId, endpoint, tag] = JSON.parse(key) as [
      string,
      Endpoint,
      string,
    ];
    return { nsgId, endpoint, tag, inside };
  });
  const [src] = box.source;
  const [dst] = box.destination;
  const [sourcePort] = box.sourcePort;
  const [destinationPort] = box.destinationPort;
  if (!src || !dst || !sourcePort || !destinationPort) return;
  let s = src.first;
  let d = dst.first;
  if (
    s === d &&
    tags.some(
      (t) =>
        t.endpoint === "source" &&
        box.terms.get(JSON.stringify([t.nsgId, "destination", t.tag])) ===
          !t.inside,
    )
  ) {
    if (d < dst.last) d++;
    else if (box.destination[1]) d = box.destination[1].first;
    else if (s < src.last) s++;
    else if (box.source[1]) s = box.source[1].first;
    else return;
  }
  const bytes = box.family === "ipv4" ? 4 : 16;
  const ip = (n: bigint) =>
    ipaddr
      .fromByteArray(
        Array.from({ length: bytes }, (_, i) =>
          Number((n >> BigInt(8 * (bytes - i - 1))) & 255n),
        ),
      )
      .toString();
  return {
    source: ip(s),
    destination: ip(d),
    protocol: box.protocol,
    sourcePort: Number(sourcePort.first),
    destinationPort: Number(destinationPort.first),
    tags,
  };
}

export interface ExcludedPolicyMatch {
  match: PolicyRow;
  /** Proven earlier passes that make this exclusion unreachable. */
  exceptions?: readonly PolicyRow[];
}

function subtractMatch(pending: readonly Box[], match: Box) {
  return pending.flatMap((box) => {
    const overlap = intersection(box, match);
    return overlap ? remainder(box, overlap) : [box];
  });
}

/** Find a concrete overlap after excluding every possible earlier match. */
export function hasPolicyOverlap(
  rule: PolicyRow,
  layer: PolicyRow,
  excluded: readonly ExcludedPolicyMatch[],
  direction: Direction,
  prefixes: readonly string[],
  wholeLocal: boolean,
) {
  const local = direction === "inbound" ? "destination" : "source";
  const subnet = addressUnion(prefixes);
  for (const family of ["ipv4", "ipv6"] as const) {
    const scope = subnet.filter((range) => range.family === family);
    if (!scope.length) continue;
    for (const protocol of protocols) {
      const universe = {
        family,
        protocol,
        source: all[family],
        destination: all[family],
        [local]: scope,
        sourcePort: allPorts,
        destinationPort: allPorts,
        terms: noTerms,
      };
      const boxes = (row: PolicyRow) =>
        ruleBoxes(row, "", universe, { local: [] });
      const [a] = boxes(rule);
      const [b] = boxes(layer);
      if (!a || !b) continue;
      const pair = intersection(a, b);
      const hit = pair && intersection(pair, universe);
      if (!hit) continue;
      let pending = [hit];
      for (const { match, exceptions } of excluded) {
        const [bounds] = boxes(match);
        const overlap = bounds && intersection(hit, bounds);
        if (!overlap) continue;
        let removed = [overlap];
        for (const exception of exceptions ?? []) {
          const [pass] = boxes(exception);
          if (pass) removed = subtractMatch(removed, pass);
          if (removed.length > 256) {
            // Keep the entire possible exclusion if its exceptions fragment it.
            removed = [overlap];
            break;
          }
        }
        for (const box of removed) {
          pending = subtractMatch(pending, box);
          if (!pending.length || pending.length > 256) break;
        }
        if (!pending.length || pending.length > 256) break;
      }
      // The NIC observation gives associations, not endpoint IPs. Require
      // the same remote address and service to match anywhere on the local side.
      if (
        pending.length <= 256 &&
        pending.some(
          (box) => !wholeLocal || minus(scope, box[local]).length === 0,
        )
      )
        return true;
    }
  }
  return false;
}
