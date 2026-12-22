import { createHash } from "node:crypto";
import {
  parseAddress,
  parseCidr,
  type Rule,
  type ServiceObject,
} from "@nsgfw/model";
import limits from "./limits.v1.json" with { type: "json" };
import type {
  Direction,
  PackedRule,
  PartitionKey,
  PortRange,
  ServiceMatch,
} from "./types.js";

/** Coverage has already pruned the own side before it calls the packer. */
export interface ResolvedSide {
  prefixes: readonly string[];
  serviceTags: readonly string[];
  any: boolean;
  asgIds?: readonly string[];
  fallbacks?: readonly { objectId: string; prefixes: readonly string[] }[];
}

interface Partition {
  key: PartitionKey;
  values: string[];
  family?: 4 | 6;
}

function compare<T extends string | bigint>(a: T, b: T) {
  return a < b ? -1 : a > b ? 1 : 0;
}

// Numeric intervals handle both address families without enumerating hosts.
function prefixPartitions(
  values: readonly string[],
  objectId?: string,
): Partition[] {
  const entries = [...new Set(values)]
    .map((value) => {
      const [address, mask] = value.includes("/")
        ? parseCidr(value)
        : ([parseAddress(value), undefined] as const);
      const family = address.kind() === "ipv4" ? 4 : 6;
      const width = family === 4 ? 32 : 128;
      const length = mask ?? width;
      const first = address
        .toByteArray()
        .reduce((n, byte) => (n << 8n) + BigInt(byte), 0n);
      const prefix =
        address.toString() + (mask === undefined ? "" : "/" + String(mask));
      return {
        family,
        first,
        last: first + (1n << BigInt(width - length)) - 1n,
        prefix,
      };
    })
    .sort(
      (a, b) =>
        compare(a.first, b.first) ||
        compare(b.last, a.last) ||
        compare(a.prefix, b.prefix),
    );
  const partitions: Partition[] = [];
  for (const family of [4, 6] as const) {
    let last = -1n;
    const prefixes: string[] = [];
    for (const entry of entries) {
      if (entry.family !== family || entry.last <= last) continue;
      last = entry.last;
      prefixes.push(entry.prefix);
    }
    if (prefixes.length)
      partitions.push({
        key:
          objectId === undefined
            ? ["prefix", family]
            : ["fallback", objectId, family],
        family,
        values: prefixes,
      });
  }
  return partitions;
}

/** The address sets that get an NSG rule of their own on this side. */
export function partitions(side: ResolvedSide): Partition[] {
  if (side.any || side.prefixes.includes("*"))
    return [{ key: ["any"], values: ["*"] }];
  const result = prefixPartitions(side.prefixes);
  const fallbacks = new Map<string, string[]>();
  for (const { objectId, prefixes } of side.fallbacks ?? []) {
    const list = fallbacks.get(objectId) ?? [];
    for (const prefix of prefixes) list.push(prefix);
    fallbacks.set(objectId, list);
  }
  for (const objectId of [...fallbacks.keys()].sort()) {
    result.push(...prefixPartitions(fallbacks.get(objectId) ?? [], objectId));
  }
  const tags = new Map<string, string>();
  for (const tag of [...side.serviceTags].sort())
    tags.set(tag.toLowerCase(), tag);
  for (const [id, tag] of [...tags].sort(([a], [b]) => compare(a, b))) {
    result.push({ key: ["tag", id], values: [tag] });
  }
  const ids = [
    ...new Set((side.asgIds ?? []).map((id) => id.toLowerCase())),
  ].sort();
  const size = limits.limits.asgChunkSize.value;
  for (let i = 0; i < ids.length; i += size) {
    result.push({
      key: ["asg", i / size],
      family: 4,
      values: ids.slice(i, i + size),
    });
  }
  return result;
}

export function portRanges(
  ports: ServiceMatch["destinationPorts"],
): readonly PortRange[] {
  if (ports === "*") return [{ from: 0, to: 65535 }];
  return "from" in ports ? [ports] : ports;
}

function mergePorts(ranges: PortRange[]): ServiceMatch["destinationPorts"] {
  const merged: PortRange[] = [];
  for (const range of ranges.sort((a, b) => a.from - b.from || a.to - b.to)) {
    const last = merged.at(-1);
    if (last && range.from <= last.to + 1)
      last.to = Math.max(last.to, range.to);
    else merged.push({ ...range });
  }
  const first = merged[0];
  if (!first || (first.from === 0 && first.to === 65535)) return "*";
  return merged.length === 1 ? first : merged;
}

function protocolGroups(services: readonly ServiceObject[]): ServiceMatch[] {
  if (services.some((s) => s.kind === "anyService"))
    return [{ protocol: "*", destinationPorts: "*" }];
  const protocols = {
    tcp: "Tcp",
    udp: "Udp",
    icmp: "Icmp",
    esp: "Esp",
    ah: "Ah",
  } as const;
  const groups: ServiceMatch[] = [];
  for (const p of Object.keys(protocols) as (keyof typeof protocols)[]) {
    const matching = services.filter(
      (s) => s.kind === "service" && s.protocol === p,
    );
    if (matching.length)
      groups.push({
        protocol: protocols[p],
        destinationPorts: mergePorts(
          matching.flatMap((s) => ("ports" in s ? [s.ports] : [])),
        ),
      });
  }
  return groups;
}

export function packRule(
  rule: Rule,
  direction: Direction,
  source: ResolvedSide,
  destination: ResolvedSide,
  services: readonly ServiceObject[],
): PackedRule[] {
  const sources = partitions(source);
  const destinations = partitions(destination);
  // ARM compares resource names case-insensitively. Escape the marker too.
  const idComponent = rule.id.replace(/[A-Z_]/g, (c) => "_" + c.toLowerCase());
  // Respect the UTF-16 field length without leaving half a surrogate pair.
  const description = `Rule ${rule.id}: ${rule.name}`
    .slice(0, limits.limits.descriptionLength.value)
    .replace(/[\uD800-\uDBFF]$/, "");
  const rules: PackedRule[] = [];
  for (const group of protocolGroups(services)) {
    for (const from of sources) {
      for (const to of destinations) {
        if (from.family && to.family && from.family !== to.family) continue;
        const key = JSON.stringify([group.protocol, from.key, to.key]);
        const hash = createHash("sha256")
          .update(key, "utf8")
          .digest("hex")
          .slice(0, 8);
        rules.push({
          ...group,
          origin: { kind: "rule", ruleId: rule.id },
          access: rule.action,
          sourcePorts: "*",
          source: from.values,
          destination: to.values,
          sourcePartition: from.key,
          destinationPartition: to.key,
          description,
          name: `nsgfw-r${idComponent}-${direction === "inbound" ? "in" : "out"}-${hash}`,
        });
      }
    }
  }
  return rules;
}
