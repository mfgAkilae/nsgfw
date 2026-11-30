import { anyService, anyAddress, type Rule, type RuleBase } from "@nsgfw/model";
import { required, resolveCoverage } from "../coverage.js";
import { portRanges } from "../packing.js";
import type { PlacementInventory, ServiceMatch } from "../types.js";
import { addressMapper, UnsupportedMatch } from "./addresses.js";
import { legacyPolicy } from "./legacy.js";
import { changedFlows } from "./changed-flows.js";
import { placementOverlap } from "./intersection.js";
import { mergeRules, type CycleBreak } from "./merge.js";
import type {
  ImportProvenance,
  ImportOptions,
  ImportResult,
  ZoneImport,
  LegacyRule,
  ImportNote,
} from "./types.js";

export type * from "./types.js";

function allPorts(ports: ServiceMatch["destinationPorts"]) {
  let next = 0;
  for (const { from, to } of [...portRanges(ports)].sort(
    (a, b) => a.from - b.from,
  )) {
    if (from > next) return false;
    next = Math.max(next, to + 1);
  }
  return next === 65536;
}

function mapServices(
  base: RuleBase,
  row: LegacyRule,
  nextId: () => string,
  origin: ImportProvenance,
  notes: ImportNote[],
) {
  if (!allPorts(row.sourcePorts)) throw new UnsupportedMatch("source ports");
  const full = allPorts(row.destinationPorts);
  if (row.protocol === "*" && full) return [anyService.id];
  const protocol = (
    {
      Tcp: "tcp",
      Udp: "udp",
      Icmp: "icmp",
      Esp: "esp",
      Ah: "ah",
      "*": "*",
    } as const
  )[row.protocol];
  if (protocol === "*")
    notes.push({ severity: "warning", code: "anyProtocolWithPorts", origin });
  const ids = new Set<string>();
  for (const p of protocol === "*" ? (["tcp", "udp"] as const) : [protocol]) {
    if (p !== "tcp" && p !== "udp") {
      if (!full) throw new UnsupportedMatch(row.protocol + " with ports");
      const existing = base.services.find((s) => s.protocol === p);
      if (existing) ids.add(existing.id);
      else {
        const id = nextId();
        base.services.push({ id, name: p, kind: "service", protocol: p });
        ids.add(id);
      }
    } else
      for (const ports of portRanges(row.destinationPorts)) {
        const existing = base.services.find(
          (s) =>
            s.protocol === p &&
            "ports" in s &&
            s.ports.from === ports.from &&
            s.ports.to === ports.to,
        );
        if (existing) ids.add(existing.id);
        else {
          const id = nextId();
          base.services.push({
            id,
            name:
              p +
              "/" +
              String(ports.from) +
              (ports.to === ports.from ? "" : "-" + String(ports.to)),
            kind: "service",
            protocol: p,
            ports: { ...ports },
          });
          ids.add(id);
        }
      }
  }
  if (!ids.size) throw new UnsupportedMatch("empty port selection");
  return [...ids];
}

function reservedIds(
  reserved: readonly string[] | (() => string),
  existing: Iterable<string>,
  kind: string,
) {
  const used = new Set(existing);
  let index = 0;
  return () => {
    const id = typeof reserved === "function" ? reserved() : reserved[index++];
    if (!id || id.trim() !== id || used.has(id))
      throw new RangeError(
        "Missing or invalid reserved Import " + kind + " ID",
      );
    used.add(id);
    return id;
  };
}

/** Propose an onboarding Change set against a validated Rule base containing
 * the onboarded Zones and their pinned inventory. No live resource lookups. */
export function importNsgs(
  input: RuleBase,
  inventory: PlacementInventory,
  snapshots: readonly ZoneImport[],
  options: ImportOptions,
): ImportResult {
  const base: RuleBase = {
    ...input,
    addresses: [...input.addresses],
    services: [...input.services],
    zones: [...input.zones],
  };
  const coverage = resolveCoverage(base, inventory);
  const nextRuleId = reservedIds(
    options.ruleIds,
    input.rules.map((r) => r.id),
    "Rule",
  );
  const nextId = reservedIds(
    options.objectIds,
    [
      anyAddress.id,
      anyService.id,
      ...[
        ...base.addresses,
        ...base.services,
        ...base.zones,
        ...base.serviceGroups,
      ].map((o) => o.id),
    ],
    "Object",
  );
  const notes: ImportNote[] = [];
  const provenance: ImportResult["provenance"] = [];
  const proposedDefaults: ImportResult["proposedDefaults"] = [];
  const lists: Rule[][] = [];
  const policies = new Map<string, ReturnType<typeof legacyPolicy>>();
  const seen = new Set<string>();
  for (const snapshot of snapshots.toSorted((a, b) =>
    a.zoneId < b.zoneId ? -1 : a.zoneId > b.zoneId ? 1 : 0,
  )) {
    const { zoneId, nsg } = snapshot;
    const omitted = new Set(snapshot.omitRuleIds);
    const zoneIndex = base.zones.findIndex((z) => z.id === zoneId);
    const zone = base.zones[zoneIndex];
    if (!zone || seen.has(zoneId))
      throw new RangeError("Unknown or repeated Import Zone: " + zoneId);
    seen.add(zoneId);
    const policy = legacyPolicy(
      snapshot,
      zone,
      required(coverage.zonePrefixes, zoneId, "Zone prefixes"),
      inventory,
      coverage.zones,
    );
    policies.set(zoneId, policy);
    const flags = policy.defaults;
    proposedDefaults.push({ zoneId, flags });
    base.zones[zoneIndex] = {
      ...zone,
      settings: { ...zone.settings, inheritedDefaults: flags },
    };
    if (!nsg) continue;
    const address = addressMapper(
      base,
      inventory,
      coverage,
      zone,
      nextId,
      notes,
    );
    for (const direction of ["inbound", "outbound"] as const) {
      const list: Rule[] = [];

      let previous = -1;
      let shadowed = false;
      for (const row of nsg.rules
        .filter((r) => r.direction === direction)
        .sort((a, b) => a.priority - b.priority)) {
        if (row.priority === previous)
          throw new RangeError(
            "Duplicate NSG priority: " + String(row.priority),
          );
        previous = row.priority;
        if (omitted.has(row.id)) continue;
        const origin = {
          zoneId,
          nsgId: nsg.id,
          nsgRuleId: row.id,
          name: row.name,
          priority: row.priority,
          direction,
        };
        if (row.ipv6OnlyAsgMembership)
          notes.push({
            severity: "warning",
            code: "externalAsgIpv6Only",
            origin,
          });
        try {
          const [own, far] =
            direction === "inbound"
              ? [row.destination, row.source]
              : [row.source, row.destination];
          const nearIds = address(own, false, origin);
          if (!nearIds.length) {
            notes.push({ severity: "info", code: "disjointOwnSide", origin });
            continue;
          }
          if (
            direction === "inbound" &&
            far.every((v) => v.toLowerCase() === "azureloadbalancer") &&
            far.length
          ) {
            if (row.access === "allow") {
              notes.push({ severity: "info", code: "platformAllow", origin });
              continue;
            }
            notes.push({ severity: "warning", code: "platformDeny", origin });
          }
          const universal =
            nearIds.includes(zoneId) &&
            far.includes("*") &&
            row.protocol === "*" &&
            allPorts(row.sourcePorts) &&
            allPorts(row.destinationPorts);
          // A reachable deny-all can override the Intra-zone default, egress
          // allow, or another list. Only drop it when redundancy is proven.
          if (universal && shadowed && row.access === "deny") {
            notes.push({ severity: "info", code: "redundantDenyAll", origin });
            continue;
          }
          const farIds = address(far, true, origin);
          const service = mapServices(base, row, nextId, origin, notes);
          const id = nextRuleId();
          list.push({
            id,
            name: row.name,
            owner: { ...options.owner },
            comment: "",
            ticketReference: "",
            enabled: true,
            action: row.access,
            service,
            source: direction === "inbound" ? farIds : nearIds,
            destination: direction === "inbound" ? nearIds : farIds,
          });
          provenance.push({ ruleId: id, origin });
          shadowed ||= universal;
        } catch (error) {
          if (!(error instanceof UnsupportedMatch)) throw error;
          notes.push({
            severity: "blocking",
            code: "unsupportedMatch",
            origin,
            value: error.message,
          });
        }
      }
      if (list.length) lists.push(list);
    }
  }
  if (notes.some((n) => n.severity === "blocking"))
    return { ruleBase: null, provenance, notes, proposedDefaults };
  const cycles: CycleBreak[] = [];
  base.rules = mergeRules(
    input.rules,
    lists,
    placementOverlap(
      { ...base, rules: [...input.rules, ...lists.flat()] },
      inventory,
      coverage.zonePrefixes,
    ),
    notes,
    cycles,
    options.folders,
  );
  changedFlows(
    base,
    inventory,
    snapshots,
    policies,
    new Set(input.rules.map((r) => r.id)),
    provenance,
    cycles,
    notes,
  );
  return { ruleBase: base, provenance, notes, proposedDefaults };
}
