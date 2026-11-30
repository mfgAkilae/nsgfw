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

  function combinations(group: readonly MemberAtom[], ctx: Context) {
    if (!group.some((a) => ctx.denied.has(a.asg)))
      return [group.filter((a) => a.join)];
    if (group.length > Math.log2(memberCombinationLimit)) return null;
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
    for (const [id, own] of byNic) {
      const nic = nics.get(id);
      if (!nic) continue;
      const combos = combinations(own, ctx);
      if (!combos) throw limit([id], own);
      const found = single(nic, own, combos, ctx, base, reference);
      if (found) failures.push({ step, nics: [id], ...found });
    }
    const ids = [...byNic.keys()].sort();
    for (let i = 0; i < ids.length; i++)
      for (let j = i + 1; j < ids.length; j++) {
        const a = nics.get(ids[i] ?? ""),
          b = nics.get(ids[j] ?? "");
        const atomsA = byNic.get(ids[i] ?? "") ?? [],
          atomsB = byNic.get(ids[j] ?? "") ?? [];
        if (!a || !b) continue;
        const asgsA = new Set(atomsA.map((x) => x.asg)),
          asgsB = new Set(atomsB.map((x) => x.asg));
        if (!affects(asgsA, a, b, [ctx]) || !affects(asgsB, a, b, [ctx]))
          continue;
        const both = [...atomsA, ...atomsB];
        const combos = combinations(both, ctx);
        if (!combos) throw limit([a.nicId, b.nicId], both);
        const found = joint(a, b, combos, ctx, base, reference);
        if (found) failures.push({ step, nics: [a.nicId, b.nicId], ...found });
      }
    if (failures.length)
      throw new MemberStepError("memberCombination", failures);
  }

  const before = context(input.deployed);
  const after = context(input.target);
  // An atom that, alone on the Deployed members, only closes under the
  // Deployed NSG contents goes first. Every other atom goes last.
  const first: MemberAtom[] = [],
    last: MemberAtom[] = [];
  for (const atom of atoms) {
    const nic = nics.get(atom.nicId);
    if (!nic) continue;
    const opens = single(
      nic,
      [atom],
      [[atom]],
      before,
      deployedMembers,
      deployedMembers,
    );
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
  // A last-step write waits for a first-step write when the atoms of both
  // interfaces can decide a common flow, and always on the same interface.
  const firstNics = new Map<string, Set<string>>();
  const lastNics = new Map<string, Set<string>>();
  for (const [group, into] of [
    [first, firstNics],
    [last, lastNics],
  ] as const)
    for (const atom of group)
      into.set(
        atom.nicId,
        (into.get(atom.nicId) ?? new Set<string>()).add(atom.asg),
      );
  const boundaries: [string, string][] = [];
  for (const [a, asgsA] of firstNics)
    for (const [b, asgsB] of lastNics) {
      const x = nics.get(a),
        y = nics.get(b);
      if (!x || !y) continue;
      if (
        a === b ||
        (affects(asgsA, x, y, [before, after]) &&
          affects(asgsB, x, y, [before, after]))
      )
        boundaries.push([a, b]);
    }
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
