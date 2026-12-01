import { addressRange, addressUnion, type AddressRange } from "./prefixes.js";
import {
  allIpv4,
  ipv4Minus,
  ipv4Overlaps,
  openedFlow,
  sideOpenings,
  witness,
  type CrossingWitness,
  type FlowSides,
  type PlanPolicy,
  type PolicyRow,
} from "./flow-space.js";
import type { Direction } from "./types.js";

/** The Managed ASGs on the IPv4 IP configurations of one network interface. */
export interface NicMembership {
  nicId: string;
  environmentId: string;
  vnetId: string;
  /** IPv4 addresses. A network interface without one has no atom. */
  ips: readonly string[];
  asgs: readonly string[];
}
export interface ManagedAsgState {
  id: string;
  environmentId: string;
  vnetId: string;
  location: string | null;
}
export interface MemberAtom {
  nicId: string;
  asg: string;
  join: boolean;
}
export interface MemberStepWrite {
  step: 1 | 2;
  join: string[];
  leave: string[];
  /** The interface after this step. */
  value: NicMembership;
}
export interface MemberStepFlow {
  step: 1 | 2;
  nics: string[];
  atoms: readonly MemberAtom[];
  witness: CrossingWitness | null;
}
export const memberCombinationLimit = 4096;

export class MemberStepError extends Error {
  readonly code = "notOrderable";
  constructor(
    readonly reason: "memberCombination" | "memberCombinationLimit",
    readonly flows: readonly MemberStepFlow[],
  ) {
    super(
      reason === "memberCombinationLimit"
        ? "A member step has more than " +
            String(memberCombinationLimit) +
            " combinations for one pair of endpoints. Split the Change set."
        : "A member step opens a flow in some combination of its atoms: " +
            flows.map((f) => f.nics.join(" ↔ ")).join(", "),
    );
  }
}

interface MemberSubnet {
  vnetId: string;
  prefixes: readonly string[];
  nsgId: string | null;
}
interface MemberState {
  nsgs: readonly PlanPolicy[];
  subnets: readonly MemberSubnet[];
}
export interface MemberStepInput {
  deployed: MemberState;
  target: MemberState;
  deployedMembers: readonly NicMembership[];
  targetMembers: readonly NicMembership[];
  /** Pinned IPv4 members of every ASG an NSG rule can reference. */
  asgs: ReadonlyMap<string, readonly string[]>;
  /** The address space the VirtualNetwork tag resolves to in a VNet. */
  local: (vnetId: string) => readonly AddressRange[];
}

const key = (id: string) => id.toLowerCase();
type Membership = ReadonlyMap<string, readonly string[]>;
const ipv4 = (ips: readonly string[]) =>
  addressUnion(ips.filter((ip) => !ip.includes(":")));

function asgsOf(row: PolicyRow) {
  const result: string[] = [];
  for (const side of ["source", "destination"] as const)
    if (row[`${side}Partition`]?.[0] === "asg")
      for (const id of row[side]) result.push(key(id));
  return result;
}
function references(
  policy: PlanPolicy | null | undefined,
  asgs: ReadonlySet<string>,
  directions: readonly Direction[] = ["inbound", "outbound"],
) {
  return (
    !!policy &&
    directions.some((d) =>
      policy[d].some((row) => asgsOf(row).some((id) => asgs.has(id))),
    )
  );
}

function membershipFor(
  pinned: Membership,
  members: readonly NicMembership[],
  managed: Iterable<string>,
) {
  const result = new Map<string, readonly string[]>(pinned);
  const owned = new Map<string, string[]>();
  for (const id of managed) owned.set(key(id), []);
  for (const member of members)
    for (const asg of member.asgs) {
      const ips = owned.get(key(asg)) ?? [];
      ips.push(...member.ips);
      owned.set(key(asg), ips);
    }
  for (const [id, ips] of owned) result.set(id, ips);
  return result;
}

function applyAtoms(
  base: Membership,
  atoms: readonly MemberAtom[],
  ipsOf: (nic: string) => readonly string[],
) {
  if (!atoms.length) return base;
  const result = new Map(base);
  for (const atom of atoms) {
    const ips = ipsOf(atom.nicId);
    const current = result.get(atom.asg) ?? [];
    result.set(
      atom.asg,
      atom.join
        ? [...current, ...ips.filter((ip) => !current.includes(ip))]
        : current.filter((ip) => !ips.includes(ip)),
    );
  }
  return result;
}

function memberContext(state: MemberState, local: MemberStepInput["local"]) {
  const policies = new Map(state.nsgs.map((n) => [key(n.managedNsgId), n]));
  const subnets = state.subnets.map((s) => ({
    ranges: ipv4(s.prefixes),
    policy: s.nsgId ? (policies.get(key(s.nsgId)) ?? null) : null,
    local: local(s.vnetId),
  }));
  const covered = addressUnion(
    state.subnets.flatMap((s) => s.prefixes.filter((p) => !p.includes(":"))),
  );
  const denied = new Set(
    state.nsgs.flatMap((n) =>
      [...n.inbound, ...n.outbound].flatMap((row) =>
        row.access === "deny" ? asgsOf(row) : [],
      ),
    ),
  );
  const subnetOf = (ip: string) => {
    const point = addressRange(ip).first;
    return subnets.find((s) =>
      s.ranges.some((r) => r.first <= point && point <= r.last),
    );
  };
  return {
    subnets,
    outside: ipv4Minus(allIpv4, covered),
    denied,
    subnetOf,
  };
}
type Context = ReturnType<typeof memberContext>;

function sides(
  out: Context["subnets"][number] | undefined,
  into: Context["subnets"][number] | undefined,
  members: Membership,
): FlowSides {
  return {
    outbound: {
      policy: out?.policy ?? null,
      facts: { local: out?.local ?? [], asgs: members },
    },
    inbound: {
      policy: into?.policy ?? null,
      facts: { local: into?.local ?? [], asgs: members },
    },
  };
}

function subsets<T>(items: readonly T[]) {
  const result: T[][] = [];
  for (let mask = 0; mask < 1 << items.length; mask++)
    result.push(items.filter((_, i) => mask & (1 << i)));
  return result;
}

/** Issue 209: network interfaces that no address set of the member step
 * tells apart. Swapping the addresses of two interfaces of one class maps
 * every subnet, VirtualNetwork space, NSG rule literal and pinned member
 * list onto itself, so both pass or fail each check alike. An interface that
 * shares an address with another, or changes its IPv4 addresses, stays alone. */
function memberClasses(
  input: MemberStepInput,
  nics: ReadonlyMap<string, NicMembership>,
  managed: ReadonlySet<string>,
) {
  const sets: { first: bigint; last: bigint; id: number }[] = [];
  const names = new Map<string, number>();
  const add = (name: string, ranges: () => readonly AddressRange[]) => {
    if (names.has(name)) return;
    const id = names.size;
    names.set(name, id);
    for (const r of ranges())
      if (r.family === "ipv4") sets.push({ first: r.first, last: r.last, id });
  };
  const parsed = new Map<string, AddressRange | null>();
  const literal = (value: string) => {
    let range = parsed.get(value);
    if (range === undefined) {
      try {
        range = addressRange(value);
      } catch {
        range = null;
      }
      parsed.set(value, range);
    }
    return range;
  };
  for (const state of [input.deployed, input.target]) {
    for (const s of state.subnets) {
      add("subnet\0" + s.prefixes.join("\0"), () => ipv4(s.prefixes));
      add("local\0" + key(s.vnetId), () => input.local(s.vnetId));
    }
    // An NSG rule side unites its literals, as the IP fallback lists members.
    for (const nsg of state.nsgs)
      for (const row of [...nsg.inbound, ...nsg.outbound])
        for (const side of ["source", "destination"] as const)
          if (row[`${side}Partition`]?.[0] !== "asg")
            add("literal\0" + row[side].join("\0"), () =>
              row[side].flatMap((value) => literal(value) ?? []),
            );
  }
  for (const [id, ips] of input.asgs)
    if (!managed.has(key(id)))
      add("pinned\0" + key(id), () => ips.flatMap((ip) => literal(ip) ?? []));

  const holders = new Map<bigint, Set<string>>();
  const repeated = new Set<string>();
  // An address is read only where a check needs it, so one that does not
  // parse leaves its interface alone and fails there, if at all.
  const unread = new Set<string>();
  const pointOf = (id: string, ip: string) => {
    try {
      return addressRange(ip).first;
    } catch {
      unread.add(id);
      return null;
    }
  };
  for (const member of [...input.deployedMembers, ...input.targetMembers]) {
    const id = key(member.nicId);
    for (const ip of member.ips) {
      if (ip.includes(":")) continue;
      const point = pointOf(id, ip);
      if (point === null) continue;
      holders.set(point, (holders.get(point) ?? new Set<string>()).add(id));
    }
  }
  for (const list of [input.deployedMembers, input.targetMembers]) {
    const seen = new Set<string>();
    for (const member of list) {
      const id = key(member.nicId);
      if (seen.has(id)) repeated.add(id);
      seen.add(id);
    }
  }

  // One sweep over the sorted addresses keeps the sets that contain each.
  const points = [...holders.keys()].sort((a, b) => (a < b ? -1 : 1));
  const byFirst = [...sets].sort((a, b) => (a.first < b.first ? -1 : 1));
  const byLast = [...sets].sort((a, b) => (a.last < b.last ? -1 : 1));
  const active = new Map<number, number>();
  const signature = new Map<bigint, string>();
  let i = 0,
    j = 0;
  for (const point of points) {
    for (; i < byFirst.length && (byFirst[i]?.first ?? point) <= point; i++) {
      const id = byFirst[i]?.id ?? 0;
      active.set(id, (active.get(id) ?? 0) + 1);
    }
    for (; j < byLast.length && (byLast[j]?.last ?? point) < point; j++) {
      const id = byLast[j]?.id ?? 0;
      const count = (active.get(id) ?? 0) - 1;
      if (count) active.set(id, count);
      else active.delete(id);
    }
    signature.set(point, [...active.keys()].sort((a, b) => a - b).join(","));
  }

  const deployed = new Map(input.deployedMembers.map((m) => [key(m.nicId), m]));
  const target = new Map(input.targetMembers.map((m) => [key(m.nicId), m]));
  const ipv4Set = (m: NicMembership | undefined) =>
    m && [...new Set(m.ips.filter((ip) => !ip.includes(":")))].sort();
  const classes = new Map<string, number>();
  const result = new Map<string, number>();
  for (const [id, nic] of nics) {
    const before = deployed.get(id),
      after = target.get(id);
    const was = ipv4Set(before),
      will = ipv4Set(after);
    const points = nic.ips.flatMap((ip) => pointOf(id, ip) ?? []);
    const alone =
      unread.has(id) ||
      repeated.has(id) ||
      (was && will && was.join() !== will.join()) ||
      points.some((p) => (holders.get(p)?.size ?? 0) > 1);
    const name = alone
      ? "\0" + id
      : JSON.stringify([
          points.map((p) => signature.get(p) ?? "").sort(),
          (before?.asgs ?? []).map(key).sort(),
          (after?.asgs ?? []).map(key).sort(),
        ]);
    let index = classes.get(name);
    if (index === undefined) {
      index = classes.size;
      classes.set(name, index);
    }
    result.set(id, index);
  }
  return { of: (id: string) => result.get(id) ?? -1 };
}

/** Every first-step write of `before` precedes every last-step write of
 * `after` (ADR 0024). */
export interface MemberBoundary {
  before: string[];
  after: string[];
}

/** A last-step write waits for a first-step write when the atoms of both
 * interfaces can decide a common flow, and always on the same interface.
 * They can when an NSG of either interface's subnets references an ASG of
 * each one's atoms. That depends only on the ASGs of an interface's atoms
 * and on the ASGs its subnets' NSGs reference, so interfaces alike in both
 * share their boundaries (issue 221). */
function memberBoundaries(
  first: readonly MemberAtom[],
  last: readonly MemberAtom[],
  nics: ReadonlyMap<string, NicMembership>,
  ctxs: readonly Context[],
): MemberBoundary[] {
  const atomAsgs = (group: readonly MemberAtom[]) => {
    const result = new Map<string, Set<string>>();
    for (const atom of group)
      result.set(
        atom.nicId,
        (result.get(atom.nicId) ?? new Set<string>()).add(atom.asg),
      );
    return result;
  };
  const firstNics = atomAsgs(first),
    lastNics = atomAsgs(last);
  const relevant = new Set([...first, ...last].map((a) => a.asg));
  const byPolicy = new Map<PlanPolicy, string[]>();
  const referenced = (nic: NicMembership) => {
    const result = new Set<string>();
    for (const ctx of ctxs)
      for (const ip of nic.ips) {
        const policy = ctx.subnetOf(ip)?.policy;
        if (!policy) continue;
        let asgs = byPolicy.get(policy);
        if (!asgs) {
          asgs = [...policy.inbound, ...policy.outbound]
            .flatMap(asgsOf)
            .filter((id) => relevant.has(id));
          byPolicy.set(policy, asgs);
        }
        for (const id of asgs) result.add(id);
      }
    return result;
  };
  const meets = (asgs: ReadonlySet<string>, refs: ReadonlySet<string>) =>
    [...asgs].some((id) => refs.has(id));
  const signature = (asgs: ReadonlySet<string>, refs: ReadonlySet<string>) =>
    JSON.stringify([[...asgs].sort(), [...refs].sort()]);

  const groups: { asgs: Set<string>; refs: Set<string>; nics: string[] }[] = [];
  const groupOf = new Map<string, number>();
  const named = new Map<string, number>();
  for (const [id, asgs] of firstNics) {
    const nic = nics.get(id);
    if (!nic) continue;
    const refs = referenced(nic);
    const name = signature(asgs, refs);
    let index = named.get(name);
    if (index === undefined) {
      index = groups.length;
      named.set(name, index);
      groups.push({ asgs, refs, nics: [] });
    }
    groups[index]?.nics.push(id);
    groupOf.set(id, index);
  }
  const links = new Map<string, number[]>();
  const result = new Map<string, MemberBoundary>();
  const own: MemberBoundary[] = [];
  for (const [id, asgs] of lastNics) {
    const nic = nics.get(id);
    if (!nic) continue;
    const refs = referenced(nic);
    const name = signature(asgs, refs);
    let linked = links.get(name);
    if (!linked) {
      linked = groups.flatMap((g, i) =>
        (meets(g.asgs, g.refs) || meets(g.asgs, refs)) &&
        (meets(asgs, g.refs) || meets(asgs, refs))
          ? [i]
          : [],
      );
      links.set(name, linked);
    }
    const mine = groupOf.get(id);
    if (mine !== undefined && !linked.includes(mine))
      own.push({ before: [id], after: [id] });
    if (!linked.length) continue;
    const across = linked.join();
    let boundary = result.get(across);
    if (!boundary) {
      boundary = {
        before: linked.flatMap((i) => groups[i]?.nics ?? []),
        after: [],
      };
      result.set(across, boundary);
    }
    boundary.after.push(id);
  }
  return [...result.values(), ...own];
}

/** ADR 0024: plan membership as atoms in two member steps and test every
 * combination of each step's atoms per pair of endpoints. */
export function planMemberSteps(input: MemberStepInput) {
  const deployed = new Map(input.deployedMembers.map((m) => [key(m.nicId), m]));
  const target = new Map(input.targetMembers.map((m) => [key(m.nicId), m]));
  const managed = new Set(
    [...input.deployedMembers, ...input.targetMembers].flatMap((m) =>
      m.asgs.map(key),
    ),
  );
  const atoms: MemberAtom[] = [];
  const nics = new Map<string, NicMembership>();
  for (const id of new Set([...deployed.keys(), ...target.keys()])) {
    const before = deployed.get(id),
      after = target.get(id);
    const nic = after ?? before;
    if (!nic) continue;
    const ips = [
      ...new Set(
        [...(before?.ips ?? []), ...(after?.ips ?? [])].filter(
          (ip) => !ip.includes(":"),
        ),
      ),
    ];
    // ASG membership is written on IPv4 IP configurations only.
    if (!ips.length) continue;
    nics.set(id, { ...nic, nicId: id, ips });
    const was = new Set(before?.asgs.map(key));
    const will = new Set(after?.asgs.map(key));
    for (const asg of [...will].sort())
      if (!was.has(asg)) atoms.push({ nicId: id, asg, join: true });
    for (const asg of [...was].sort())
      if (!will.has(asg)) atoms.push({ nicId: id, asg, join: false });
  }
  const ipsOf = (nic: string) => nics.get(nic)?.ips ?? [];
  const deployedMembers = membershipFor(
    input.asgs,
    input.deployedMembers,
    managed,
  );
  const targetMembers = membershipFor(input.asgs, input.targetMembers, managed);
  const context = (state: MemberState) => memberContext(state, input.local);
  const classes = atoms.length
    ? memberClasses(input, nics, managed)
    : { of: () => -1 };

  const exceeds = (group: readonly MemberAtom[], ctx: Context) =>
    group.length > Math.log2(memberCombinationLimit) &&
    group.some((a) => ctx.denied.has(a.asg));
  function combinations(group: readonly MemberAtom[], ctx: Context) {
    if (!group.some((a) => ctx.denied.has(a.asg)))
      return [group.filter((a) => a.join)];
    return subsets(group);
  }

  /** One interface against every address outside it. Other interfaces keep
   * their membership in the step's base, which is one real combination. */
  function single(
    nic: NicMembership,
    atoms: readonly MemberAtom[],
    combos: readonly (readonly MemberAtom[])[],
    ctx: Context,
    base: Membership,
    reference: Membership,
  ) {
    const own = ipv4(nic.ips);
    const others = ipv4Minus(allIpv4, own);
    // An atom left out of a combination still differs from the reference.
    const asgs = new Set(atoms.map((a) => a.asg));
    const refIn = ctx.subnets.filter((s) =>
      references(s.policy, asgs, ["inbound"]),
    );
    const refOut = ctx.subnets.filter((s) =>
      references(s.policy, asgs, ["outbound"]),
    );
    for (const ip of nic.ips) {
      const point = ipv4([ip]);
      const home = ctx.subnetOf(ip);
      for (const combo of combos) {
        const members = applyAtoms(base, combo, ipsOf);
        for (const direction of ["outbound", "inbound"] as const) {
          const mine = home && references(home.policy, asgs, [direction]);
          const peers = new Set(direction === "outbound" ? refIn : refOut);
          if (mine) {
            const opened = sideOpenings(
              sides(home, home, members)[direction],
              sides(home, home, reference)[direction],
              direction,
              direction === "outbound" ? point : others,
              direction === "outbound" ? others : point,
            );
            const spans = opened.flatMap((b) =>
              direction === "outbound" ? b.destination : b.source,
            );
            for (const s of ctx.subnets)
              if (ipv4Overlaps(s.ranges, spans)) peers.add(s);
            // No managed NSG filters the far side outside every subnet.
            const box = opened.find((b) =>
              ipv4Overlaps(
                ctx.outside,
                direction === "outbound" ? b.destination : b.source,
              ),
            );
            if (box) return { atoms: combo, witness: witness(box) ?? null };
          }
          for (const peer of peers) {
            const remote = ipv4Minus(peer.ranges, own);
            const [source, destination, from, to] =
              direction === "outbound"
                ? [point, remote, home, peer]
                : [remote, point, peer, home];
            const hit = openedFlow(
              source,
              destination,
              sides(from, to, members),
              sides(from, to, reference),
            );
            if (hit) return { atoms: combo, witness: witness(hit) ?? null };
          }
        }
      }
    }
  }

  function affects(
    asgs: ReadonlySet<string>,
    a: NicMembership,
    b: NicMembership,
    ctxs: readonly Context[],
  ) {
    return ctxs.some((ctx) =>
      [...a.ips, ...b.ips].some((ip) =>
        references(ctx.subnetOf(ip)?.policy, asgs),
      ),
    );
  }

  function joint(
    a: NicMembership,
    b: NicMembership,
    combos: readonly (readonly MemberAtom[])[],
    ctx: Context,
    base: Membership,
    reference: Membership,
  ) {
    for (const combo of combos) {
      const members = applyAtoms(base, combo, ipsOf);
      for (const [x, y] of [
        [a, b],
        [b, a],
      ] as const)
        for (const from of x.ips)
          for (const to of y.ips) {
            const out = ctx.subnetOf(from),
              into = ctx.subnetOf(to);
            const hit = openedFlow(
              ipv4([from]),
              ipv4([to]),
              sides(out, into, members),
              sides(out, into, reference),
            );
            if (hit) return { atoms: combo, witness: witness(hit) ?? null };
          }
    }
  }

  function validate(
    step: 1 | 2,
    group: readonly MemberAtom[],
    ctx: Context,
    base: Membership,
    reference: Membership,
  ) {
    const byNic = new Map<string, MemberAtom[]>();
    for (const atom of group) {
      const list = byNic.get(atom.nicId) ?? [];
      list.push(atom);
      byNic.set(atom.nicId, list);
    }
    const failures: MemberStepFlow[] = [];
    const limit = (ids: string[], atoms: MemberAtom[]) =>
      new MemberStepError("memberCombinationLimit", [
        { step, nics: ids, atoms, witness: null },
      ]);
    // Only a class that fails is checked interface by interface, so the
    // failures keep their order and witnesses.
    const opens = new Map<number, boolean>();
    for (const [id, own] of byNic) {
      const nic = nics.get(id);
      if (!nic) continue;
      if (exceeds(own, ctx)) throw limit([id], own);
      const c = classes.of(id);
      if (opens.get(c) === false) continue;
      const found = single(
        nic,
        own,
        combinations(own, ctx),
        ctx,
        base,
        reference,
      );
      opens.set(c, !!found);
      if (found) failures.push({ step, nics: [id], ...found });
    }
    const ids = [...byNic.keys()].sort();
    // Once a pair exceeds the limit the step fails with the first such pair,
    // so later pairs need only the cheap limit check, not the joint one.
    const pair = (i: number, j: number, limitOnly = false) => {
      const a = nics.get(ids[i] ?? ""),
        b = nics.get(ids[j] ?? "");
      const atomsA = byNic.get(ids[i] ?? "") ?? [],
        atomsB = byNic.get(ids[j] ?? "") ?? [];
      if (!a || !b) return;
      const asgsA = new Set(atomsA.map((x) => x.asg)),
        asgsB = new Set(atomsB.map((x) => x.asg));
      if (!affects(asgsA, a, b, [ctx]) || !affects(asgsB, a, b, [ctx])) return;
      const both = [...atomsA, ...atomsB];
      if (exceeds(both, ctx)) return { limit: limit([a.nicId, b.nicId], both) };
      if (limitOnly) return;
      const found = joint(a, b, combinations(both, ctx), ctx, base, reference);
      return found && { flow: { step, nics: [a.nicId, b.nicId], ...found } };
    };
    const members = new Map<number, number[]>();
    ids.forEach((id, i) => {
      const c = classes.of(id);
      const list = members.get(c);
      if (list) list.push(i);
      else members.set(c, [i]);
    });
    const groups = [...members.values()];
    let first: [number, number] | undefined;
    const joints: { i: number; j: number; flow: MemberStepFlow }[] = [];
    for (let x = 0; x < groups.length; x++)
      for (let y = x; y < groups.length; y++) {
        const p = groups[x] ?? [],
          q = groups[y] ?? [];
        const [i = -1, j = -1] =
          x === y ? p : [p[0] ?? -1, q[0] ?? -1].sort((a, b) => a - b);
        if (i < 0 || j < 0) continue;
        const found = pair(i, j, !!first);
        if (!found) continue;
        if ("limit" in found) {
          if (!first || i < first[0] || (i === first[0] && j < first[1]))
            first = [i, j];
          continue;
        }
        for (const a of p)
          for (const b of q) {
            if (x === y && a >= b) continue;
            const [m, n] = a < b ? [a, b] : [b, a];
            const exact = pair(m, n);
            if (exact && "flow" in exact)
              joints.push({ i: m, j: n, flow: exact.flow });
          }
      }
    if (first) {
      const found = pair(...first);
      if (found && "limit" in found) throw found.limit;
    }
    joints.sort((a, b) => a.i - b.i || a.j - b.j);
    failures.push(...joints.map((f) => f.flow));
    if (failures.length)
      throw new MemberStepError("memberCombination", failures);
  }

  const before = context(input.deployed);
  const after = context(input.target);
  // An atom that, alone on the Deployed members, only closes under the
  // Deployed NSG contents goes first. Every other atom goes last.
  const first: MemberAtom[] = [],
    last: MemberAtom[] = [];
  const alone = new Map<string, boolean>();
  for (const atom of atoms) {
    const nic = nics.get(atom.nicId);
    if (!nic) continue;
    const name = JSON.stringify([classes.of(atom.nicId), atom.asg, atom.join]);
    let opens = alone.get(name);
    if (opens === undefined) {
      opens = !!single(
        nic,
        [atom],
        [[atom]],
        before,
        deployedMembers,
        deployedMembers,
      );
      alone.set(name, opens);
    }
    (opens ? last : first).push(atom);
  }
  validate(1, first, before, deployedMembers, deployedMembers);
  const afterFirst = applyAtoms(deployedMembers, first, ipsOf);
  validate(2, last, after, afterFirst, targetMembers);

  const writes: MemberStepWrite[] = [];
  const current = new Map(
    [...nics.keys()].map((id) => [
      id,
      new Set(deployed.get(id)?.asgs.map(key) ?? []),
    ]),
  );
  for (const [step, group] of [
    [1, first],
    [2, last],
  ] as const) {
    const byNic = new Map<string, MemberAtom[]>();
    for (const atom of group)
      byNic.set(atom.nicId, [...(byNic.get(atom.nicId) ?? []), atom]);
    for (const [id, own] of [...byNic].sort(([a], [b]) => a.localeCompare(b))) {
      const nic = nics.get(id);
      const asgs = current.get(id);
      if (!nic || !asgs) continue;
      for (const atom of own)
        if (atom.join) asgs.add(atom.asg);
        else asgs.delete(atom.asg);
      writes.push({
        step,
        join: own.filter((a) => a.join).map((a) => a.asg),
        leave: own.filter((a) => !a.join).map((a) => a.asg),
        value: {
          ...nic,
          ips: (target.get(id) ?? deployed.get(id) ?? nic).ips,
          asgs: [...asgs].sort(),
        },
      });
    }
  }
  const boundaries = memberBoundaries(first, last, nics, [before, after]);
  return {
    atoms: { first, last },
    writes,
    boundaries,
    nics,
    afterFirst,
    deployedMembers,
    targetMembers,
  };
}
export type MemberStepPlan = ReturnType<typeof planMemberSteps>;

export interface MemberFlowChange {
  opens: boolean;
  nicId: string;
  direction: Direction;
  witness: CrossingWitness;
}

/** The flows that change between the deployed and the target membership
 * under the target NSG contents: per changed interface address, one witness
 * per peer subnet (or the space outside every subnet), direction and effect. */
export function memberFlowChanges(input: MemberStepInput, limit = 20) {
  const before = new Map(input.deployedMembers.map((m) => [key(m.nicId), m]));
  const after = new Map(input.targetMembers.map((m) => [key(m.nicId), m]));
  const managed = new Set(
    [...input.deployedMembers, ...input.targetMembers].flatMap((m) =>
      m.asgs.map(key),
    ),
  );
  const was = membershipFor(input.asgs, input.deployedMembers, managed);
  const will = membershipFor(input.asgs, input.targetMembers, managed);
  const ctx = memberContext(input.target, input.local);
  const result: MemberFlowChange[] = [];
  for (const id of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const from = new Set(before.get(id)?.asgs.map(key));
    const to = new Set(after.get(id)?.asgs.map(key));
    if (from.size === to.size && [...from].every((asg) => to.has(asg)))
      continue;
    const ips = (after.get(id) ?? before.get(id))?.ips ?? [];
    const own = ipv4(ips);
    for (const ip of ips.filter((ip) => !ip.includes(":"))) {
      const point = ipv4([ip]);
      const home = ctx.subnetOf(ip);
      for (const peer of [...ctx.subnets, undefined]) {
        const remote = peer ? ipv4Minus(peer.ranges, own) : ctx.outside;
        if (!remote.length) continue;
        for (const direction of ["outbound", "inbound"] as const) {
          const [source, destination, out, into] =
            direction === "outbound"
              ? [point, remote, home, peer]
              : [remote, point, peer, home];
          for (const opens of [true, false]) {
            const [candidate, reference] = opens ? [will, was] : [was, will];
            const box = openedFlow(
              source,
              destination,
              sides(out, into, candidate),
              sides(out, into, reference),
            );
            const found = box && witness(box);
            if (!found) continue;
            result.push({ opens, nicId: id, direction, witness: found });
            if (result.length >= limit) return result;
          }
        }
      }
    }
  }
  return result;
}
