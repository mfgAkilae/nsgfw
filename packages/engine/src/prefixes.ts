import ipaddr from "ipaddr.js";
import { parseAddress, parseCidr } from "@nsgfw/model";

export interface AddressRange {
  family: "ipv4" | "ipv6";
  first: bigint;
  last: bigint;
}

export function ipText(family: AddressRange["family"], value: bigint) {
  const width = family === "ipv4" ? 4 : 16;
  const bytes = Array.from({ length: width }, (_, i) =>
    Number((value >> BigInt(8 * (width - i - 1))) & 255n),
  );
  return ipaddr.fromByteArray(bytes).toString();
}

const decimalOctet = /^(?:0|[1-9]\d{0,2})$/;

function decimalIpv4Range(prefix: string): AddressRange | undefined {
  // 255.255.255.255/32 is the longest canonical spelling.
  if (typeof prefix !== "string" || prefix.length > 18) return;
  const slash = prefix.indexOf("/");
  const octets = (slash < 0 ? prefix : prefix.slice(0, slash)).split(".");
  if (octets.length !== 4) return;

  let width = 32;
  if (slash >= 0) {
    const length = prefix.slice(slash + 1);
    if (!decimalOctet.test(length)) return;
    width = Number(length);
    if (width > 32) return;
  }
  let value = 0;
  for (const octet of octets) {
    if (!decimalOctet.test(octet)) return;
    const byte = Number(octet);
    if (byte > 255) return;
    value = value * 256 + byte;
  }

  // Arithmetic stays exact through 2**32, including the /0 block size.
  const size = 2 ** (32 - width);
  const first = value - (value % size);
  return {
    family: "ipv4",
    first: BigInt(first),
    last: BigInt(first + size - 1),
  };
}

export function addressRange(prefix: string): AddressRange {
  const decimal = decimalIpv4Range(prefix);
  if (decimal) return decimal;

  const [address, length] = prefix.includes("/")
    ? parseCidr(prefix)
    : [parseAddress(prefix), undefined];
  const family = address.kind();
  const bits = family === "ipv4" ? 32 : 128;
  const hostBits = BigInt(bits - (length ?? bits));
  const value = address
    .toByteArray()
    .reduce((n, byte) => (n << 8n) + BigInt(byte), 0n);
  const first = (value >> hostBits) << hostBits;
  return { family, first, last: first + (1n << hostBits) - 1n };
}

/** Parsed once per distinct prefix in one translation, including both Versions. */
export function rangeReader() {
  const cache = new Map<string, AddressRange>();
  return (prefix: string) => {
    let range = cache.get(prefix);
    if (!range) {
      range = addressRange(prefix);
      cache.set(prefix, range);
    }
    return range;
  };
}

function compare(a: AddressRange, b: AddressRange): number {
  if (a.family !== b.family) return a.family === "ipv4" ? -1 : 1;
  if (a.first !== b.first) return a.first < b.first ? -1 : 1;
  return a.last === b.last ? 0 : a.last > b.last ? -1 : 1;
}

export function prefixList(
  prefixes: readonly string[],
  read = addressRange,
): string[] {
  const sorted = prefixes
    .map((prefix) => ({ prefix, ...read(prefix) }))
    .sort(
      (a, b) =>
        compare(a, b) ||
        (a.prefix < b.prefix ? -1 : a.prefix > b.prefix ? 1 : 0),
    );
  const result: string[] = [];
  let previous: AddressRange | undefined;
  for (const entry of sorted) {
    if (
      !previous ||
      previous.family !== entry.family ||
      entry.last > previous.last
    ) {
      result.push(entry.prefix);
      previous = entry;
    }
  }
  return result;
}

// Adjacent ranges jointly prove coverage, but emitted address lists retain the
// original prefixes. An IPv4 address can never cover an IPv6 address.
export function addressUnion(
  prefixes: Iterable<string>,
  read = addressRange,
): AddressRange[] {
  const ranges: AddressRange[] = [];
  for (const range of Array.from(prefixes, read).sort(compare)) {
    const previous = ranges.at(-1);
    if (
      previous &&
      previous.family === range.family &&
      range.first <= previous.last + 1n
    ) {
      if (range.last > previous.last) previous.last = range.last;
    } else ranges.push({ ...range });
  }
  return ranges;
}

export function overlaps(a: AddressRange, b: AddressRange): boolean {
  return a.family === b.family && a.first <= b.last && b.first <= a.last;
}

export function coveredBy(
  part: AddressRange,
  ranges: readonly AddressRange[],
): boolean {
  const hit = firstOverlap(part, ranges);
  return !!hit && hit.first <= part.first && part.last <= hit.last;
}

/** Binary search over the sorted, disjoint intervals returned by addressUnion. */
export function firstOverlap(
  part: AddressRange,
  ranges: readonly AddressRange[],
) {
  let lo = 0,
    hi = ranges.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const r = ranges[mid];
    if (
      r &&
      (r.family < part.family ||
        (r.family === part.family && r.last < part.first))
    )
      lo = mid + 1;
    else hi = mid;
  }
  const hit = ranges[lo];
  return hit && overlaps(hit, part) ? hit : undefined;
}

/** Managed Zones may overlap. Each subtree stores its greatest end address so
 * a query visits only branches that can intersect, even with nested prefixes. */
export function zoneRangeIndex(
  prefixes: ReadonlyMap<string, readonly string[]>,
  read: typeof addressRange,
) {
  type Entry = { range: AddressRange; zoneId: string; max: bigint };
  const families: Record<AddressRange["family"], Entry[]> = {
    ipv4: [],
    ipv6: [],
  };
  for (const [zoneId, values] of prefixes)
    for (const value of values) {
      const range = read(value);
      families[range.family].push({ zoneId, range, max: range.last });
    }
  for (const entries of Object.values(families)) {
    entries.sort((a, b) => compare(a.range, b.range));
    function build(lo: number, hi: number): bigint {
      if (lo >= hi) return -1n;
      const mid = (lo + hi) >>> 1;
      const root = entries[mid];
      if (!root) return -1n;
      for (const end of [build(lo, mid), build(mid + 1, hi)])
        if (end > root.max) root.max = end;
      return root.max;
    }
    build(0, entries.length);
  }
  return (
    part: AddressRange,
    visit: (zoneId: string, range: AddressRange) => boolean,
  ): boolean => {
    const entries = families[part.family];
    function every(lo: number, hi: number): boolean {
      if (lo >= hi) return true;
      const mid = (lo + hi) >>> 1;
      const root = entries[mid];
      if (!root || root.max < part.first) return true;
      if (!every(lo, mid)) return false;
      if (root.range.first > part.last) return true;
      return (
        (root.range.last < part.first || visit(root.zoneId, root.range)) &&
        every(mid + 1, hi)
      );
    }
    return every(0, entries.length);
  };
}
export function overlap(
  left: readonly string[],
  right: readonly string[],
): boolean {
  const ranges = right.map(addressRange);
  return left.some((prefix) => {
    const range = addressRange(prefix);
    return ranges.some((other) => overlaps(range, other));
  });
}
