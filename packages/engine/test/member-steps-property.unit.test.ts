import { isDeepStrictEqual } from "node:util";
import { expect, it } from "vitest";
import {
  addressUnion,
  planMemberSteps,
  planWrites,
  type NicMembership,
  type PlanPolicy,
  type PolicyRow,
} from "../src/index.js";
import type { MemberStepInput } from "../src/member-steps.js";
import { writeOutcome, writeStates } from "./member-barriers.js";
import { memberMove } from "./member-scale.js";
import { outcome, randomMemberStep } from "./member-steps-random.js";
import { referencePlanMemberSteps } from "./reference/member-steps.js";
import { referencePlanWrites } from "./reference/write-plan.js";

// Issue 209: member steps planned by the grouped planner and by the planner
// before issue 209. The perf project runs many more random steps.
it("plans random member steps exactly as the planner before issue 209", () => {
  const tally = { planned: 0, failed: 0 };
  const seen: Record<string, number> = {};
  for (let seed = 1; seed <= 120; seed++) {
    const { input, has } = randomMemberStep(seed);
    const grouped = outcome(() => planMemberSteps(input));
    const reference = outcome(() => referencePlanMemberSteps(input));
    if (!isDeepStrictEqual(grouped, reference))
      expect({ seed, grouped }).toEqual({ seed, grouped: reference });
    if ("error" in grouped) tally.failed++;
    else tally.planned++;
    for (const [name, on] of Object.entries(has))
      if (on) seen[name] = (seen[name] ?? 0) + 1;
  }
  expect(tally.planned).toBeGreaterThan(90);
  expect(tally.failed).toBeGreaterThan(3);
  for (const name of [
    "multiIp",
    "ipv6",
    "vnets",
    "tags",
    "unions",
    "seven",
    "multiAsg",
    "moves",
    "cases",
  ])
    expect(seen[name] ?? 0, name).toBeGreaterThan(20);
}, 60_000);

it.each(["trivial", "realistic", "unorderable", "fallback"] as const)(
  "plans a tier of interfaces that move between Managed ASGs as before issue 209 (%s)",
  (rules) => {
    const { input } = memberMove(12, rules);
    const grouped = outcome(() => planMemberSteps(input));
    expect(grouped).toEqual(outcome(() => referencePlanMemberSteps(input)));
    if (rules !== "unorderable") return;
    // Every interface and every pair of the class fails, each with its own
    // witness.
    expect(grouped).toMatchObject({
      error: { reason: "memberCombination" },
    });
    const flows = "error" in grouped ? (grouped.error.flows as unknown[]) : [];
    expect(flows).toHaveLength(12 + (12 * 11) / 2);
  },
);

const groups = ["g0", "g1", "g2", "g3", "g4", "g5", "g6"];
const fromAsg = (
  name: string,
  priority: number,
  access: PolicyRow["access"],
  asg: string,
): PolicyRow => ({
  name,
  priority,
  access,
  protocol: "*",
  source: [asg],
  sourcePartition: ["asg", 1],
  destination: ["*"],
  destinationPorts: "*",
});
const member = (
  nicId: string,
  ip: string,
  asgs: readonly string[],
): NicMembership => ({
  nicId,
  environmentId: "env",
  vnetId: "v1",
  ips: [ip],
  asgs,
});
const local = addressUnion(["10.0.0.0/16"]);

it("names the first pair above the combination limit when its class comes second", () => {
  // n0 and n2 share a class in subnet b, n1 and n3 one in subnet a. The pair
  // of classes (n0, n1) comes before the pair inside the first class (n0, n2).
  const nsgs: PlanPolicy[] = [
    { managedNsgId: "a", inbound: [], outbound: [] },
    {
      managedNsgId: "b",
      inbound: [
        fromAsg("deny", 100, "deny", "g0"),
        ...groups
          .slice(1)
          .map((g, i) => fromAsg("allow-" + g, 200 + i, "allow", g)),
      ],
      outbound: [],
    },
  ];
  const subnets = [
    { vnetId: "v1", prefixes: ["10.0.1.0/28"], nsgId: "a" },
    { vnetId: "v1", prefixes: ["10.0.2.0/28"], nsgId: "b" },
  ];
  const ips = ["10.0.2.4", "10.0.1.4", "10.0.2.5", "10.0.1.5"];
  const input: MemberStepInput = {
    deployed: { nsgs, subnets },
    target: { nsgs, subnets },
    deployedMembers: ips.map((ip, i) => member("n" + String(i), ip, [])),
    targetMembers: ips.map((ip, i) => member("n" + String(i), ip, groups)),
    asgs: new Map(groups.map((g) => [g, []])),
    local: () => local,
  };
  const grouped = outcome(() => planMemberSteps(input));
  expect(grouped).toEqual(outcome(() => referencePlanMemberSteps(input)));
  expect(grouped).toMatchObject({
    error: {
      reason: "memberCombinationLimit",
      flows: [{ nics: ["n0", "n1"] }],
    },
  });
  const { deployed, target, facts } = writeStates(input);
  expect(writeOutcome(() => planWrites(deployed, target, facts))).toEqual(
    writeOutcome(() => referencePlanWrites(deployed, target, facts)),
  );
});

it("plans past an unreadable address as the planner before issue 209", () => {
  const nsgs: PlanPolicy[] = [
    {
      managedNsgId: "a",
      inbound: [fromAsg("allow", 100, "allow", "g0")],
      outbound: [],
    },
  ];
  const subnets = [{ vnetId: "v1", prefixes: ["10.0.1.0/28"], nsgId: "a" }];
  const step = (other: readonly string[]): MemberStepInput => ({
    deployed: { nsgs, subnets },
    target: { nsgs, subnets },
    deployedMembers: [
      member("n0", "10.0.1.4", []),
      member("n1", "10.0.1.5", []),
      member("n2", "10.0.1.x", ["g1"]),
    ],
    targetMembers: [
      member("n0", "10.0.1.4", ["g0"]),
      member("n1", "10.0.1.5", ["g0"]),
      member("n2", "10.0.1.x", other),
    ],
    asgs: new Map([
      ...groups.map((g): [string, string[]] => [g, []]),
      ["x0", ["10.0.1.y"]],
    ]),
    local: () => local,
  });
  // An interface without atoms and an External ASG no rule uses are never
  // read.
  const unchanged = step(["g1"]);
  const grouped = outcome(() => planMemberSteps(unchanged));
  expect(grouped).toEqual(outcome(() => referencePlanMemberSteps(unchanged)));
  expect(grouped).toHaveProperty("value.writes", [
    expect.objectContaining({ join: ["g0"] }),
    expect.objectContaining({ join: ["g0"] }),
  ]);
  // One with atoms fails as before.
  const changed = step(["g0", "g1"]);
  const failed = outcome(() => planMemberSteps(changed));
  expect(failed).toEqual(outcome(() => referencePlanMemberSteps(changed)));
  expect(failed).toHaveProperty("error");
});

// Issue 221: the write plan with barriers orders random member steps, the
// tiers and the first-limit case exactly as the write plan before issue 221.
it("orders random member steps exactly as the write plan before issue 221", () => {
  const tally = { planned: 0, failed: 0, barriers: 0 };
  for (let seed = 1; seed <= 120; seed++) {
    const { deployed, target, facts } = writeStates(
      randomMemberStep(seed).input,
    );
    const plan = writeOutcome(() => {
      const result = planWrites(deployed, target, facts);
      tally.barriers += result.barriers.length;
      return result;
    });
    const reference = writeOutcome(() =>
      referencePlanWrites(deployed, target, facts),
    );
    if (!isDeepStrictEqual(plan, reference))
      expect({ seed, plan }).toEqual({ seed, plan: reference });
    if ("error" in plan) tally.failed++;
    else tally.planned++;
  }
  expect(tally.planned).toBeGreaterThan(90);
  expect(tally.failed).toBeGreaterThan(3);
  expect(tally.barriers).toBeGreaterThan(0);
}, 60_000);

it("orders random member steps across two Environments exactly as the write plan before issue 221", () => {
  // Every odd network interface belongs to a second Environment.
  const parity = (nicId: string) => Number(nicId.slice(1)) % 2;
  const split = (members: readonly NicMembership[] = []) =>
    members.map((m) => (parity(m.nicId) ? { ...m, environmentId: "env2" } : m));
  const environment = (write: string) =>
    /^nic[12]:/.test(write) ? parity(write.slice(5)) : undefined;
  const crosses = (before: string, after: string) =>
    environment(before) !== undefined &&
    environment(after) !== undefined &&
    environment(before) !== environment(after);
  const tally = { planned: 0, barriers: 0, crossing: 0 };
  for (let seed = 1; seed <= 120; seed++) {
    const states = writeStates(randomMemberStep(seed).input);
    const deployed = {
      ...states.deployed,
      members: split(states.deployed.members),
    };
    const target = { ...states.target, members: split(states.target.members) };
    const plan = writeOutcome(() => {
      const result = planWrites(deployed, target, states.facts);
      tally.barriers += result.barriers.length;
      if (
        result.edges.some((e) => crosses(e.before, e.after)) ||
        result.barriers.some((b) =>
          b.before.some((before) => crosses(before, b.after[0] ?? "")),
        )
      )
        tally.crossing++;
      return result;
    });
    const reference = writeOutcome(() =>
      referencePlanWrites(deployed, target, states.facts),
    );
    if (!isDeepStrictEqual(plan, reference))
      expect({ seed, plan }).toEqual({ seed, plan: reference });
    if (!("error" in plan)) tally.planned++;
  }
  expect(tally.planned).toBeGreaterThan(90);
  expect(tally.barriers).toBeGreaterThan(0);
  expect(tally.crossing).toBeGreaterThan(5);
}, 60_000);

it.each(["trivial", "realistic", "unorderable", "fallback"] as const)(
  "orders tiers of interfaces that move between Managed ASGs as before issue 221 (%s)",
  (rules) => {
    for (const size of [2, 3, 12, 40]) {
      const { deployed, target, facts } = memberMove(size, rules);
      expect(
        writeOutcome(() => planWrites(deployed, target, facts)),
        String(size),
      ).toEqual(
        writeOutcome(() => referencePlanWrites(deployed, target, facts)),
      );
    }
  },
  60_000,
);
