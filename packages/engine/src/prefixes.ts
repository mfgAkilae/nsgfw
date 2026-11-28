import ipaddr from "ipaddr.js";

export interface AddressRange {
  family: "ipv4" | "ipv6";
  first: bigint;
  last: bigint;
}

export function addressRange(prefix: string): AddressRange {
  const [address, length] = prefix.includes("/")
    ? ipaddr.parseCIDR(prefix)
    : [ipaddr.parse(prefix), undefined];
  const family = address.kind();
  const bits = family === "ipv4" ? 32 : 128;
  const hostBits = BigInt(bits - (length ?? bits));
  const value = address
    .toByteArray()
    .reduce((n, byte) => (n << 8n) + BigInt(byte), 0n);
  const first = (value >> hostBits) << hostBits;
  return { family, first, last: first + (1n << hostBits) - 1n };
}

function compare(a: AddressRange, b: AddressRange): number {
  if (a.family !== b.family) return a.family === "ipv4" ? -1 : 1;
  if (a.first !== b.first) return a.first < b.first ? -1 : 1;
  return a.last === b.last ? 0 : a.last > b.last ? -1 : 1;
}

export function prefixList(prefixes: readonly string[]): string[] {
  const sorted = prefixes
    .map((prefix) => ({ prefix, ...addressRange(prefix) }))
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
export function addressUnion(prefixes: Iterable<string>): AddressRange[] {
  const ranges: AddressRange[] = [];
  for (const range of Array.from(prefixes, addressRange).sort(compare)) {
    const previous = ranges.at(-1);
    if (
      previous &&
      previous.family === range.family &&
      range.first <= previous.last + 1n
    ) {
      if (range.last > previous.last) previous.last = range.last;
    } else ranges.push(range);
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
  return ranges.some(
    (r) =>
      r.family === part.family && r.first <= part.first && part.last <= r.last,
  );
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
