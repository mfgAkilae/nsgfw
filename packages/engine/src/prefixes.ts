import ipaddr from "ipaddr.js";

// RuleBase supplies validated, network-aligned IPv4 CIDRs. Numeric intervals also
// let two adjacent Internal address space entries cover a single larger Zone prefix.
interface Interval {
  first: number;
  last: number;
}

function interval(cidr: string): Interval {
  const [address, bits] = ipaddr.IPv4.parseCIDR(
    cidr.includes("/") ? cidr : `${cidr}/32`,
  );
  const size = 2 ** (32 - bits);
  const value = address.octets.reduce((value, octet) => value * 256 + octet, 0);
  const first = Math.floor(value / size) * size;
  return { first, last: first + size - 1 };
}

export function prefixList(prefixes: readonly string[]): string[] {
  const sorted = prefixes
    .map((prefix) => ({ prefix, ...interval(prefix) }))
    .sort(
      (a, b) =>
        a.first - b.first ||
        b.last - a.last ||
        (a.prefix < b.prefix ? -1 : a.prefix > b.prefix ? 1 : 0),
    );
  let last = -1;
  return sorted
    .filter((entry) => {
      if (entry.last <= last) return false;
      last = entry.last;
      return true;
    })
    .map((entry) => entry.prefix);
}

export function overlap(
  left: readonly string[],
  right: readonly string[],
): boolean {
  const others = right.map(interval);
  return left.some((prefix) => {
    const { first, last } = interval(prefix);
    return others.some((range) => first <= range.last && range.first <= last);
  });
}

// Aligned prefixes that intersect always nest. Return the narrower input.
export function intersectPrefixes(
  left: readonly string[],
  right: readonly string[],
) {
  const intersections: string[] = [];
  for (const a of left) {
    const ar = interval(a);
    for (const b of right) {
      const br = interval(b);
      if (ar.first <= br.last && br.first <= ar.last)
        intersections.push(ar.last - ar.first <= br.last - br.first ? a : b);
    }
  }
  return intersections;
}

export function internalRanges(prefixes: readonly string[]): Interval[] {
  const ranges: Interval[] = [];
  for (const prefix of prefixList(prefixes.filter((p) => !p.includes(":")))) {
    const range = interval(prefix);
    const previous = ranges.at(-1);
    if (previous && previous.last + 1 === range.first)
      previous.last = range.last;
    else ranges.push(range);
  }
  return ranges;
}

export function inside(
  prefixes: readonly string[],
  ranges: readonly Interval[],
): boolean {
  return prefixes.every((prefix) => {
    const { first, last } = interval(prefix);
    return ranges.some((range) => range.first <= first && last <= range.last);
  });
}
