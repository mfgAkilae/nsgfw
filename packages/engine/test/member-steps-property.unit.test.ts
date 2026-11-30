import { isDeepStrictEqual } from "node:util";
import { expect, it } from "vitest";
import {
  addressUnion,
  planMemberSteps,
  type NicMembership,
  type PlanPolicy,
  type PolicyRow,
} from "../src/index.js";
import type { MemberStepInput } from "../src/member-steps.js";
import { memberMove } from "./member-scale.js";
import { referencePlanMemberSteps } from "./reference/member-steps.js";

// Issue 209: small random member steps, planned by the grouped planner and
// by the planner before issue 209. The seed is fixed.
function random(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(items: readonly T[]): T => {
    const item = items[Math.floor(next() * items.length)];
    if (item === undefined) throw new Error("Empty choice");
    return item;
  };
  const some = <T>(items: readonly T[], chance: number) =>
    items.filter(() => next() < chance);
  return { next, pick, some };
}

const groups = ["g0", "g1", "g2"];
interface Endpoint {
  values: string[];
  partition?: PolicyRow["sourcePartition"];
}
const asg = (id: string): Endpoint => ({ values: [id], partition: ["asg", 1] });
const literal = (value: string): Endpoint => ({ values: [value] });
const endpoints = [
  literal("*"),
  literal("*"),
  literal("VirtualNetwork"),
  literal("10.0.1.0/28"),
  literal("10.0.1.4/31"),
  literal("10.0.2.0/28"),
  literal("10.0.2.6"),
  asg("g0"),
  asg("g1"),
  asg("g2"),
  asg("x0"),
];
const ports = ["*", { from: 80, to: 80 }, { from: 443, to: 443 }] as const;
const pool = [
  ...[4, 5, 6, 7, 8, 9].map((i) => "10.0.1." + String(i)),
  ...[4, 5, 6, 7].map((i) => "10.0.2." + String(i)),
  "10.0.9.4",
];

function scenario(seed: number): MemberStepInput {
  const { next, pick, some } = random(seed);
  const rows = (): PolicyRow[] => {
    const result: PolicyRow[] = [];
    const count = 1 + Math.floor(next() * 3);
    for (let i = 0; i < count; i++) {
      const source = pick(endpoints),
        destination = pick(endpoints);
      const port = pick(ports);
      result.push({
        name: "r" + String(i),
        priority: 100 + 10 * i,
        access: next() < 0.5 ? "deny" : "allow",
        protocol: port === "*" && next() < 0.5 ? "*" : "Tcp",
        source: source.values,
        destination: destination.values,
        destinationPorts: port,
        ...(source.partition && { sourcePartition: source.partition }),
        ...(destination.partition && {
          destinationPartition: destination.partition,
        }),
      });
    }
    if (next() < 0.7)
      result.push({
        name: "deny-all",
        priority: 4000,
        access: "deny",
        protocol: "*",
        source: ["*"],
        destination: ["*"],
        destinationPorts: "*",
      });
    return result;
  };
  const policy = (id: string): PlanPolicy => ({
    managedNsgId: id,
    inbound: rows(),
    outbound: rows(),
  });
  const deployedNsgs = ["a", "b"].map(policy);
  const targetNsgs = deployedNsgs.map((p) =>
    next() < 0.5 ? p : { ...p, inbound: rows() },
  );
  const subnets = [
    { vnetId: "v1", prefixes: ["10.0.1.0/28"], nsgId: "a" },
    {
      vnetId: "v1",
      prefixes: ["10.0.2.0/28"],
      nsgId: next() < 0.8 ? "b" : null,
    },
  ];
  // A few membership templates so that interfaces share a class.
  const templates = Array.from({ length: 1 + Math.floor(next() * 3) }, () => ({
    was: some(groups, 0.3),
    will: some(groups, 0.3),
  }));
  const count = 2 + Math.floor(next() * (next() < 0.15 ? 6 : 4));
  const deployedMembers: NicMembership[] = [];
  const targetMembers: NicMembership[] = [];
  const free = [...pool];
  for (let i = 0; i < count; i++) {
    const nicId = "n" + String(i);
    const reuse = next() < 0.08 || !free.length;
    const ip = reuse
      ? pick(pool)
      : (free.splice(Math.floor(next() * free.length), 1)[0] ?? "10.0.9.4");
    const template = pick(templates);
    const member = (ips: string[], asgs: string[]): NicMembership => ({
      nicId,
      environmentId: "env",
      vnetId: "v1",
      ips,
      asgs,
    });
    const moved = next() < 0.1 ? [pick(pool)] : [ip];
    if (next() > 0.05) deployedMembers.push(member([ip], template.was));
    if (next() > 0.05) targetMembers.push(member(moved, template.will));
  }
  const local = addressUnion(["10.0.0.0/16"]);
  return {
    deployed: { nsgs: deployedNsgs, subnets },
    target: { nsgs: targetNsgs, subnets },
    deployedMembers,
    targetMembers,
    asgs: new Map([
      ...groups.map((g): [string, string[]] => [g, []]),
      ["x0", some(pool, 0.3)],
    ]),
    local: () => local,
  };
}

function outcome(plan: () => unknown) {
  try {
    return { value: plan() };
  } catch (error) {
    const e = error as Error & { reason?: unknown; flows?: unknown };
    return { error: { message: e.message, reason: e.reason, flows: e.flows } };
  }
}

it("plans random member steps exactly as the planner before issue 209", () => {
  const tally = { planned: 0, failed: 0 };
  for (let seed = 1; seed <= 200; seed++) {
    const input = scenario(seed);
    const grouped = outcome(() => planMemberSteps(input));
    const reference = outcome(() => referencePlanMemberSteps(input));
    if (!isDeepStrictEqual(grouped, reference))
      expect({ seed, grouped }).toEqual({ seed, grouped: reference });
    if ("error" in grouped) tally.failed++;
    else tally.planned++;
  }
  expect(tally.planned).toBeGreaterThan(100);
  expect(tally.failed).toBeGreaterThan(5);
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
