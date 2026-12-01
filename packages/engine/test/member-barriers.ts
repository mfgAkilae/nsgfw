import type {
  ManagedAsgState,
  ResourceWrite,
  WriteBarrier,
  WriteEdge,
  WriteFacts,
  WriteState,
} from "../src/index.js";
import type { MemberBoundary, MemberStepInput } from "../src/member-steps.js";

// Issue 221: a barrier stands for one edge from each write before it to each
// write after it. Only tests expand barriers, to compare plans with the
// write plan before issue 221.

export function expandBarriers(plan: {
  edges: readonly WriteEdge[];
  barriers?: readonly WriteBarrier[];
}): WriteEdge[] {
  return [
    ...plan.edges,
    ...(plan.barriers ?? []).flatMap((barrier) =>
      barrier.before.flatMap((before) =>
        barrier.after.map((after) => ({
          before,
          after,
          wait: barrier.wait,
          crossings: [],
        })),
      ),
    ),
  ];
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The writes, the order and every edge of a plan, edges sorted by their
 * ends. Waits and Crossing flows stay on each edge. */
export function planShape(plan: {
  writes: readonly ResourceWrite[];
  steps: readonly (readonly string[])[];
  edges: readonly WriteEdge[];
  barriers?: readonly WriteBarrier[];
}) {
  return {
    writes: plan.writes,
    steps: plan.steps,
    edges: expandBarriers(plan).sort(
      (a, b) => compare(a.before, b.before) || compare(a.after, b.after),
    ),
  };
}

/** The pairs of network interfaces a member-step plan bounds, sorted. */
export function boundaryPairs(
  boundaries: readonly MemberBoundary[] | readonly (readonly string[])[],
) {
  return boundaries
    .flatMap((b): (readonly string[])[] =>
      "before" in b ? b.before.flatMap((x) => b.after.map((y) => [x, y])) : [b],
    )
    .map((pair) => [...pair])
    .sort((a, b) => compare(a.join("\0"), b.join("\0")));
}

/** A plan or its failure, in a form both write plans share. */
export function writeOutcome(
  plan: () => Parameters<typeof planShape>[0],
): { value: ReturnType<typeof planShape> } | { error: unknown } {
  try {
    return { value: planShape(plan()) };
  } catch (error) {
    const e = error as Error & {
      reason?: unknown;
      flows?: unknown;
      cycle?: unknown;
    };
    return {
      error: {
        message: e.message,
        reason: e.reason,
        flows: e.flows,
        cycle: e.cycle,
      },
    };
  }
}

/** The Deployed state and the target of a random member step as the write
 * plan reads them: subnets numbered, every Managed ASG some member holds,
 * and the VNets' address spaces. */
export function writeStates(input: MemberStepInput) {
  const subnets = (state: MemberStepInput["deployed"]) =>
    state.subnets.map((s, i) => ({
      subnetId: "s" + String(i),
      zoneId: "z" + String(i),
      vnetId: s.vnetId,
      prefixes: s.prefixes,
      nsgId: s.nsgId,
    }));
  const asgs = (members: MemberStepInput["deployedMembers"]) => {
    const result = new Map<string, ManagedAsgState>();
    for (const member of members)
      for (const id of member.asgs)
        result.set(id.toLowerCase(), {
          id: id.toLowerCase(),
          environmentId: member.environmentId,
          vnetId: member.vnetId,
          location: null,
        });
    return [...result.values()];
  };
  const deployed: WriteState = {
    nsgs: input.deployed.nsgs,
    subnets: subnets(input.deployed),
    asgs: asgs(input.deployedMembers),
    members: input.deployedMembers,
  };
  const target: WriteState = {
    nsgs: input.target.nsgs,
    subnets: subnets(input.target),
    asgs: asgs(input.targetMembers),
    members: input.targetMembers,
  };
  const facts: WriteFacts = {
    pinnedVnets: ["v1", "v2"].map((id) => ({
      id,
      addressSpaces:
        id === "v1" ? ["10.0.0.0/16", "fd00::/48"] : ["10.1.0.0/16"],
      peerings: [],
    })),
    asgMembers: input.asgs,
  };
  return { deployed, target, facts };
}
