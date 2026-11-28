import ipaddr from "ipaddr.js";
import {
  addressRange,
  addressUnion,
  coveredBy,
  overlaps,
  type AddressRange,
} from "../prefixes.js";
import { portRanges } from "../packing.js";
import type { PortRange, ServiceMatch } from "../types.js";
import { isPrefix } from "./addresses.js";
import type { ImportFlowWitness, TagMembership } from "./types.js";

export interface Predicate extends ServiceMatch {
  source: readonly string[];
  destination: readonly string[];
  sourcePorts: ServiceMatch["destinationPorts"];
}

interface Side {
  any: boolean;
  ranges: AddressRange[];
  tags: string[];
}
function side(values: readonly string[]): Side {
  return {
    any: values.includes("*"),
    ranges: addressUnion(values.filter(isPrefix)),
    tags: values
      .filter((v) => v !== "*" && !isPrefix(v))
      .map((v) => v.toLowerCase()),
  };
}
export function predicate(row: Predicate) {
  return {
    source: side(row.source),
    destination: side(row.destination),
    protocol: row.protocol,
    sourcePorts: portRanges(row.sourcePorts),
    destinationPorts: portRanges(row.destinationPorts),
  };
}
type Match = ReturnType<typeof predicate>;
function covers(
  ranges: readonly AddressRange[],
  family: AddressRange["family"],
  value: bigint,
) {
  return ranges.some(
    (r) => r.family === family && r.first <= value && value <= r.last,
  );
}
const lb = addressRange("168.63.129.16");
function ipText(family: AddressRange["family"], value: bigint) {
  const width = family === "ipv4" ? 4 : 16;
  const bytes = Array.from({ length: width }, (_, i) =>
    Number((value >> BigInt(8 * (width - i - 1))) & 255n),
  );
  return ipaddr.fromByteArray(bytes).toString();
}
type Term = readonly TagMembership[];
type Alternatives = Term[];

// All membership predicates on an interval are identical. When both endpoints
// are in the same interval, retain two IPs to cover equal and unequal endpoints.
function endpoints(
  rows: readonly Match[],
  global: readonly AddressRange[],
  family: AddressRange["family"],
) {
  const end = 1n << BigInt(family === "ipv4" ? 32 : 128);
  const bounds = new Set([0n, end]);
  for (const r of [
    ...global,
    lb,
    ...rows.flatMap((r) => [...r.source.ranges, ...r.destination.ranges]),
  ]) {
    if (r.family === family) {
      bounds.add(r.first);
      bounds.add(r.last + 1n);
    }
  }
  const ordered = [...bounds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return ordered.slice(1).flatMap((next, i) => {
    const first = ordered[i];
    if (first === undefined) return [];
    if (first + 1n === next) return [first];
    const middle = first + (next - first) / 2n;
    return [middle, middle - 1n];
  });
}
function ports(
  required: readonly (readonly PortRange[])[],
  prior: readonly (readonly PortRange[])[],
) {
  const starts = new Set<number>([0]);
  for (const list of [...required, ...prior])
    for (const { from, to } of list) {
      starts.add(from);
      if (to < 65535) starts.add(to + 1);
    }
  return [...starts].filter((p) =>
    required.every((list) => includesPort(list, p)),
  );
}
function includesPort(ranges: readonly PortRange[], port: number) {
  return ranges.some((r) => r.from <= port && port <= r.to);
}

function requirements(
  selector: Side,
  family: AddressRange["family"],
  address: bigint,
  local: readonly AddressRange[],
  facts: Map<string, TagMembership>,
): Alternatives {
  if (selector.any || covers(selector.ranges, family, address)) return [[]];
  const possible: Alternatives = [];
  for (const tag of selector.tags) {
    if (tag === "azureloadbalancer") {
      if (family === lb.family && address === lb.first) return [[]];
    } else if (
      covers(local, family, address) &&
      (tag === "virtualnetwork" || tag === "internet")
    ) {
      if (tag === "virtualnetwork") return [[]];
    } else {
      const ip = ipText(family, address);
      const key = ip + " " + tag;
      const fact = facts.get(key) ?? { address: ip, tag };
      facts.set(key, fact);
      possible.push([fact]);
    }
  }
  return possible;
}

function join(left: Alternatives, right: Alternatives): Alternatives {
  return left.flatMap((a) => right.map((b) => [...new Set([...a, ...b])]));
}

// Prune impossible winners before partitioning their address and port space.
function disjoint(a: Match, b: Match) {
  const sides = (x: Side, y: Side) =>
    !x.any &&
    !y.any &&
    !x.tags.length &&
    !y.tags.length &&
    !x.ranges.some((l) => y.ranges.some((r) => overlaps(l, r)));
  const ports = (x: readonly PortRange[], y: readonly PortRange[]) =>
    !x.some((l) => y.some((r) => l.from <= r.to && r.from <= l.to));
  return (
    (a.protocol !== "*" && b.protocol !== "*" && a.protocol !== b.protocol) ||
    sides(a.source, b.source) ||
    sides(a.destination, b.destination) ||
    ports(a.destinationPorts, b.destinationPorts) ||
    ports(a.sourcePorts, b.sourcePorts)
  );
}
function contains(outer: Match, inner: Match) {
  const side = (x: Side, y: Side) =>
    x.any ||
    (!y.any &&
      y.tags.every((t) => x.tags.includes(t)) &&
      y.ranges.every((r) => coveredBy(r, x.ranges)));
  const ports = (x: readonly PortRange[], y: readonly PortRange[]) =>
    y.every((r) => x.some((l) => l.from <= r.from && r.to <= l.to));
  return (
    (outer.protocol === "*" || outer.protocol === inner.protocol) &&
    side(outer.source, inner.source) &&
    side(outer.destination, inner.destination) &&
    ports(outer.sourcePorts, inner.sourcePorts) &&
    ports(outer.destinationPorts, inner.destinationPorts)
  );
}

function addressWitness(
  required: Match[],
  earlier: Match[],
  own: readonly AddressRange[],
  local: readonly AddressRange[],
  inbound: boolean,
) {
  for (const family of new Set(own.map((r) => r.family))) {
    const values = endpoints(
      [...required, ...earlier],
      [...own, ...local],
      family,
    );
    const facts = new Map<string, TagMembership>();
    const alternatives = (axis: "source" | "destination") =>
      values
        .flatMap((value) => {
          if (
            (axis === "destination") === inbound &&
            !covers(own, family, value)
          )
            return [];
          const needed = required.reduce<Alternatives>(
            (a, r) =>
              join(a, requirements(r[axis], family, value, local, facts)),
            [[]],
          );
          return needed.length
            ? [
                {
                  value,
                  needed,
                  excluded: earlier.map((r) =>
                    requirements(r[axis], family, value, local, facts),
                  ),
                },
              ]
            : [];
        })
        .sort(
          (a, b) =>
            Number(!a.needed.some((term) => !term.length)) -
            Number(!b.needed.some((term) => !term.length)),
        );
    const sources = alternatives("source");
    if (!sources.length) continue;
    const destinations = alternatives("destination");
    for (const s of sources)
      for (const d of destinations) {
        for (const present of join(s.needed, d.needed)) {
          const absent = new Set<TagMembership>();
          const shadowed = s.excluded.some((src, i) => {
            const dst = d.excluded[i] ?? [];
            if (!src.length || !dst.length) return false;
            const missed = src.some((t) => t.every((f) => present.includes(f)))
              ? dst
              : src;
            for (const term of missed) {
              const missing = term.find((f) => !present.includes(f));
              if (!missing) return true;
              absent.add(missing);
            }
            return false;
          });
          if (!shadowed)
            return {
              source: ipText(family, s.value),
              destination: ipText(family, d.value),
              insideTags: [...present],
              outsideTags: [...absent],
            };
        }
      }
  }
}

/** Find a packet matching every required row and none of the earlier rows.
 * All selectors are positive. For any conjunction of required tags, its
 * minimal true assignment avoids every avoidable earlier match. */
export function winningWitness(
  required: Match[],
  prior: Match[],
  own: readonly AddressRange[],
  local: readonly AddressRange[],
  inbound: boolean,
): ImportFlowWitness | undefined {
  if (
    required.some((a, i) => required.slice(i + 1).some((b) => disjoint(a, b)))
  )
    return;
  if (prior.some((p) => required.some((r) => contains(p, r)))) return;
  const overlapping = prior.filter((p) =>
    required.every((r) => !disjoint(p, r)),
  );
  const all = [...required, ...overlapping];
  const protocols = new Set<ServiceMatch["protocol"] | "Other">(
    all.map((r) => r.protocol),
  );
  protocols.delete("*");
  const other = (["Tcp", "Udp", "Icmp", "Esp", "Ah", "Other"] as const).find(
    (p) => !protocols.has(p),
  );
  if (other) protocols.add(other);
  for (const protocol of protocols) {
    if (
      protocol === "*" ||
      !required.every((r) => r.protocol === "*" || r.protocol === protocol)
    )
      continue;
    const candidates = overlapping.filter(
      (r) => r.protocol === "*" || r.protocol === protocol,
    );
    for (const port of ports(
      required.map((r) => r.destinationPorts),
      candidates.map((r) => r.destinationPorts),
    )) {
      const relevant = candidates.filter((r) =>
        includesPort(r.destinationPorts, port),
      );
      for (const sourcePort of ports(
        required.map((r) => r.sourcePorts),
        relevant.map((r) => r.sourcePorts),
      )) {
        const earlier = relevant.filter((r) =>
          includesPort(r.sourcePorts, sourcePort),
        );
        const addresses = addressWitness(
          required,
          earlier,
          own,
          local,
          inbound,
        );
        if (addresses)
          return { ...addresses, protocol, sourcePort, destinationPort: port };
      }
    }
  }
}
