import type { ObservedNsg } from "@nsgfw/model/inventory";
import type { RuleBase, Zone, ZoneSettings } from "@nsgfw/model";
import type { ManagedNsg, PlacementInventory } from "../types.js";
import { pinnedAsgMembers } from "../write-plan.js";
import { legacyPolicy } from "./legacy.js";
import { winningWitness } from "./witness.js";
import type { ImportResult, LegacyRule, ImportFlowWitness } from "./types.js";

function strings(value: unknown): string[] {
  if (typeof value === "string" && value) return [value];
  if (
    Array.isArray(value) &&
    value.every((v: unknown) => typeof v === "string" && v)
  )
    return value as string[];
  throw new Error("Invalid legacy NSG selector");
}
function ports(values: string[]): LegacyRule["sourcePorts"] {
  if (values.length === 1 && values[0] === "*") return "*";
  return values.map((s) => {
    const m = /^(\d+)(?:-(\d+))?$/.exec(s);
    if (!m) throw new Error("Invalid legacy port");
    const from = Number(m[1]),
      to = Number(m[2] ?? m[1]);
    if (to < from || to > 65535) throw new Error("Invalid legacy port range");
    return { from, to };
  });
}
export function snapshotRules(snapshot: ObservedNsg): LegacyRule[] {
  return snapshot.rules.map(({ id, name, properties: p }) => {
    const ranges = (side: string) => {
      const ranges = p[side + "PortRanges"];
      return ports(
        strings(
          Array.isArray(ranges) && ranges.length
            ? ranges
            : p[side + "PortRange"],
        ),
      );
    };
    const addresses = (side: string) => {
      const groups = p[side + "ApplicationSecurityGroups"];
      if (Array.isArray(groups) && groups.length) {
        return groups.map((g: unknown) => {
          if (
            !g ||
            typeof g !== "object" ||
            !("id" in g) ||
            typeof g.id !== "string" ||
            !g.id.startsWith("/")
          )
            throw new Error("Invalid legacy ASG reference");
          return g.id;
        });
      }
      const prefixes = p[side + "AddressPrefixes"];
      return strings(
        Array.isArray(prefixes) && prefixes.length
          ? prefixes
          : p[side + "AddressPrefix"],
      );
    };
    const direction = String(p.direction).toLowerCase(),
      access = String(p.access).toLowerCase();
    const protocol = (["*", "Tcp", "Udp", "Icmp", "Ah", "Esp"] as const).find(
      (v) => v.toLowerCase() === String(p.protocol).toLowerCase(),
    );
    if (
      !protocol ||
      (direction !== "inbound" && direction !== "outbound") ||
      (access !== "allow" && access !== "deny") ||
      typeof p.priority !== "number" ||
      !Number.isInteger(p.priority)
    )
      throw new Error("Invalid legacy NSG rule");
    const source = addresses("source");
    const destination = addresses("destination");
    return {
      id,
      name,
      ...(snapshot.ipv6OnlyAsgIds?.some((asg) =>
        [...source, ...destination].some((id) => id.toLowerCase() === asg),
      ) && {
        ipv6OnlyAsgMembership: true as const,
      }),
      priority: p.priority,
      protocol,
      access,
      direction,
      source,
      destination,
      sourcePorts: ranges("source"),
      destinationPorts: ranges("destination"),
    };
  });
}

/** Import Review compares both policies with the same pinned membership for
 * known ASGs. Legacy-only groups use the membership captured with the NSG. */
export function snapshotPolicyRules(
  snapshot: ObservedNsg,
  pinnedMembers?: ReadonlyMap<string, readonly string[]>,
): LegacyRule[] {
  function expand(values: readonly string[]) {
    return values.flatMap((value) => {
      if (!value.startsWith("/")) return [value];
      const id = value.toLowerCase();
      const observed = snapshot.asgMembers?.[id];
      if (!observed) throw new Error("Missing Import ASG membership");
      return pinnedMembers?.get(id) ?? observed;
    });
  }
  return snapshotRules(snapshot).map((row) => ({
    ...row,
    source: expand(row.source),
    destination: expand(row.destination),
  }));
}
export function snapshotPolicy(snapshot: ObservedNsg) {
  const rules = snapshotPolicyRules(snapshot);
  return {
    managedNsgId: snapshot.id,
    managed: false,
    inbound: rules.filter((r) => r.direction === "inbound"),
    outbound: rules.filter((r) => r.direction === "outbound"),
  };
}
export interface ImportDecision {
  sourceReview?: {
    action: "pending" | "keep" | "automatic" | "reimport";
    author: string;
    at: string;
    previous: ObservedNsg;
    current: ObservedNsg;
    edits: {
      verb: string;
      rule: import("@nsgfw/model").Rule;
      author: string;
    }[];
  };
  nsgId: string;
  disposition: "adopt" | "swap";
  preserveBehaviour: boolean;
  mode: "import" | "empty";
  /** The Zone's flags as this mapping derived them. Imports staged by an
   * earlier release have them in the onboarding operation only. */
  inheritedDefaults?: ZoneSettings["inheritedDefaults"];
  provenance: ImportResult["provenance"];
  notes: ImportResult["notes"];
  acknowledgments: { index: number; author: string; at: string }[];
}
export interface ReviewedImport extends ImportDecision {
  zoneId: string;
  canResolve?: boolean;
  noteIndices?: number[];
  snapshot: ObservedNsg;
}
export function compareImport(
  entry: ReviewedImport,
  after: ManagedNsg,
  base: RuleBase,
  inventory: PlacementInventory,
) {
  const zone = base.zones.find((z) => z.id === entry.zoneId);
  if (!zone) throw new Error("Missing Import Zone");
  const old = legacyPolicy(
    {
      zoneId: zone.id,
      preserveDefaults: false,
      nsg: {
        id: entry.nsgId,
        rules: snapshotPolicyRules(entry.snapshot, pinnedAsgMembers(inventory)),
      },
    },
    zone,
    zone.prefixes,
    inventory,
    base.zones,
  );
  // Draft membership changes describe the translated policy only.
  const members = pinnedAsgMembers(inventory, base.addresses);
  const expand = (ids: readonly string[]) =>
    ids.flatMap((id) => {
      const addresses = members.get(id.toLowerCase());
      if (!addresses) throw new RangeError("Missing pinned Import ASG: " + id);
      return addresses;
    });
  const rows = (["inbound", "outbound"] as const).flatMap((direction) =>
    after[direction].map((row) => ({
      ...row,
      id: row.name,
      direction,
      source:
        "sourcePartition" in row && row.sourcePartition[0] === "asg"
          ? expand(row.source)
          : row.source,
      destination:
        "destinationPartition" in row && row.destinationPartition[0] === "asg"
          ? expand(row.destination)
          : row.destination,
    })),
  );
  const next = legacyPolicy(
    {
      zoneId: zone.id,
      preserveDefaults: false,
      nsg: { id: after.managedNsgId, rules: rows },
    },
    zone,
    zone.prefixes,
    inventory,
    base.zones,
  );
  return comparePolicies(old, next);
}

/** An unattached subnet has no NSG filter in either direction. */
export function compareSubnetPolicies(
  zone: Zone,
  inventory: PlacementInventory,
  before: ObservedNsg | null,
  after: ObservedNsg | null,
) {
  const policy = (snapshot: ObservedNsg | null) => {
    return legacyPolicy(
      {
        zoneId: zone.id,
        preserveDefaults: false,
        nsg: snapshot
          ? { id: snapshot.id, rules: snapshotPolicyRules(snapshot) }
          : null,
      },
      zone,
      zone.prefixes,
      inventory,
      [zone],
    );
  };
  return comparePolicies(policy(before), policy(after));
}
function comparePolicies(
  old: ReturnType<typeof legacyPolicy>,
  next: ReturnType<typeof legacyPolicy>,
) {
  const changes: {
    direction: LegacyRule["direction"];
    access: LegacyRule["access"];
    before: string;
    after: string;
    witness: ImportFlowWitness;
  }[] = [];
  for (const direction of ["inbound", "outbound"] as const) {
    const before = old[direction],
      target = next[direction];
    for (const [i, a] of before.entries())
      for (const [j, b] of target.entries()) {
        if (a.row.access === b.row.access) continue;
        const witness = winningWitness(
          [a.match, b.match],
          [...before.slice(0, i), ...target.slice(0, j)].map((r) => r.match),
          old.scope,
          old.local,
          direction === "inbound",
        );
        if (witness)
          changes.push({
            direction,
            access: b.row.access,
            before: a.row.name,
            after: b.row.name,
            witness,
          });
      }
  }
  return changes;
}
