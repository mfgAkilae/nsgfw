import {
  addressUnion,
  type NicMembership,
  type PlanPolicy,
  type PolicyRow,
} from "../src/index.js";
import type { MemberBoundary, MemberStepInput } from "../src/member-steps.js";
import { boundaryPairs } from "./member-barriers.js";

// Issue 209: small random member steps for the grouped planner and the
// planner before issue 209. A seed always gives the same step.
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

interface Endpoint {
  values: string[];
  partition?: PolicyRow["sourcePartition"];
}
const asg = (...ids: string[]): Endpoint => ({
  values: ids,
  partition: ["asg", 1],
});
const literal = (...values: string[]): Endpoint => ({ values });
const ports = [
  "*",
  { from: 80, to: 80 },
  { from: 443, to: 443 },
  { from: 80, to: 443 },
] as const;
const few = ["g0", "g1", "g2", "g3"];
const all = [...few, "g4", "g5", "g6"];

/** Each step draws which of these it has: several IPv4 addresses per network
 * interface, IPv6, a second VNet with its own VirtualNetwork space, service
 * tags, NSG rule sides with several literals or several ASGs, seven Managed
 * ASGs, subnets that change between both states, and interface IDs that
 * differ in case or repeat. Two pinned External ASGs are always there.
 * `wide` lets every interface of some steps with seven ASGs change all of
 * them, which takes seconds per step. */
export function randomMemberStep(seed: number, { wide: anyWide = false } = {}) {
  const { next, pick, some } = random(seed);
  const has = (chance: number) => next() < chance;
  const multiIp = has(0.35),
    ipv6 = has(0.3),
    vnets = has(0.35),
    tags = has(0.35),
    unions = has(0.5),
    seven = has(0.25),
    multiAsg = has(0.4),
    moves = has(0.35),
    cases = has(0.3);
  const groups = seven ? all : few;

  const endpoints = [
    literal("*"),
    literal("*"),
    literal("VirtualNetwork"),
    literal("10.0.1.0/28"),
    literal("10.0.1.4/31"),
    literal("10.0.2.6"),
    literal("10.0.9.4"),
    ...few.map((g) => asg(g)),
    ...few.map((g) => asg(g)),
    asg("x0"),
    asg("x1"),
    ...(tags
      ? [literal("Internet"), literal("AzureLoadBalancer"), literal("Storage")]
      : []),
    // Interfaces in different literals of one side fall into one class.
    ...(unions
      ? [
          literal("10.0.1.4", "10.0.1.5"),
          literal("10.0.1.6", "10.0.2.4", "10.1.1.4"),
          literal("10.0.1.8/31", "VirtualNetwork"),
        ]
      : []),
    ...(vnets ? [literal("10.1.1.0/29")] : []),
    ...(ipv6
      ? [literal("fd00::/64"), literal("10.0.2.0/30", "fd00::/64")]
      : []),
    ...(multiAsg ? [asg("g2", "g3"), asg("g0", "x0"), asg("x0", "x1")] : []),
    ...(seven ? [asg("g4", "g5", "g6")] : []),
  ];
  const pool = [
    ...[4, 5, 6, 7, 8, 9].map((i) => "10.0.1." + String(i)),
    ...[4, 5, 6, 7].map((i) => "10.0.2." + String(i)),
    "10.0.9.4",
    ...(vnets ? [4, 5, 6].map((i) => "10.1.1." + String(i)) : []),
    ...(moves ? ["10.0.2.20"] : []),
  ];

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
        protocol: port === "*" && next() < 0.5 ? "*" : pick(["Tcp", "Udp"]),
        source: source.values,
        destination: destination.values,
        destinationPorts: port,
        ...(next() < 0.2 && { sourcePorts: { from: 1000, to: 2000 } }),
        ...(source.partition && { sourcePartition: source.partition }),
        ...(destination.partition && {
          destinationPartition: destination.partition,
        }),
      });
    }
    if (next() < 0.6)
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
  const deployedNsgs = (vnets ? ["a", "b", "c"] : ["a", "b"]).map(policy);
  const targetNsgs = deployedNsgs.map((p) =>
    next() < 0.5
      ? p
      : { ...p, inbound: rows(), outbound: next() < 0.5 ? p.outbound : rows() },
  );
  const subnets = () => [
    {
      vnetId: "v1",
      prefixes: ipv6 ? ["10.0.1.0/28", "fd00::/64"] : ["10.0.1.0/28"],
      nsgId: "a",
    },
    {
      vnetId: "v1",
      prefixes: moves && next() < 0.5 ? ["10.0.2.0/27"] : ["10.0.2.0/28"],
      nsgId: next() < 0.8 ? "b" : null,
    },
    ...(vnets
      ? [
          {
            vnetId: "v2",
            prefixes: ["10.1.1.0/28"],
            nsgId: next() < 0.7 ? "c" : "a",
          },
        ]
      : []),
  ];
  const deployedSubnets = subnets();
  const targetSubnets = moves ? subnets() : deployedSubnets;

  // A few membership templates so that interfaces share a class. A pair of
  // interfaces changes at most eight ASGs, or, when every template changes all
  // seven, fourteen, which fails on the combination limit.
  const everything = anyWide && seven && has(0.3);
  const templates = Array.from({ length: 1 + Math.floor(next() * 3) }, () => {
    const was = everything ? [] : some(groups, 0.3).slice(0, 2);
    const flips = new Set(
      everything
        ? groups
        : some(groups, 0.25).slice(0, 1 + Math.floor(next() * 2)),
    );
    return {
      was,
      will: groups.filter((g) => was.includes(g) !== flips.has(g)),
    };
  });
  const count = 2 + Math.floor(next() * (next() < 0.3 ? 6 : 4));
  const deployedMembers: NicMembership[] = [];
  const targetMembers: NicMembership[] = [];
  const free = [...pool];
  const cased = (id: string) => (cases && next() < 0.3 ? id.toUpperCase() : id);
  for (let i = 0; i < count; i++) {
    const nicId = "n" + String(i);
    const width = multiIp ? (next() < 0.5 ? 2 : next() < 0.3 ? 3 : 1) : 1;
    const ips: string[] = [];
    for (let j = 0; j < width; j++) {
      const reuse = next() < 0.08 || !free.length;
      ips.push(
        reuse
          ? pick(pool)
          : (free.splice(Math.floor(next() * free.length), 1)[0] ?? "10.0.9.4"),
      );
    }
    if (ipv6 && next() < 0.5) ips.push("fd00::" + String(i + 1));
    const template = pick(templates);
    const vnetId = ips[0]?.startsWith("10.1.") ? "v2" : "v1";
    const member = (ips: string[], asgs: string[]): NicMembership => ({
      nicId: cased(nicId),
      environmentId: "env",
      vnetId,
      ips,
      asgs,
    });
    const moved = next() < 0.1 ? [pick(pool)] : ips;
    if (next() > 0.05) deployedMembers.push(member(ips, template.was));
    if (next() > 0.05) targetMembers.push(member(moved, template.will));
    if (cases && next() < 0.15) deployedMembers.push(member(ips, template.was));
    if (cases && next() < 0.15)
      targetMembers.push(member(moved, template.will));
  }
  const local = addressUnion(
    ipv6 ? ["10.0.0.0/16", "fd00::/48"] : ["10.0.0.0/16"],
  );
  const remote = addressUnion(["10.1.0.0/16", "10.0.1.0/28"]);
  const input: MemberStepInput = {
    deployed: { nsgs: deployedNsgs, subnets: deployedSubnets },
    target: { nsgs: targetNsgs, subnets: targetSubnets },
    deployedMembers,
    targetMembers,
    asgs: new Map([
      ...all.map((g): [string, string[]] => [g, []]),
      ["x0", some(pool, 0.3)],
      ["x1", [...some(pool, 0.2), "10.5.0.4"]],
    ]),
    local: (vnetId) => (vnetId === "v2" ? remote : local),
  };
  return {
    input,
    has: {
      multiIp,
      ipv6,
      vnets,
      tags,
      unions,
      seven,
      multiAsg,
      moves,
      cases,
      everything,
    },
  };
}

/** A member-step plan with its boundaries as sorted pairs (issue 221), or
 * its failure. */
export function outcome(
  plan: () => {
    boundaries: readonly MemberBoundary[] | readonly (readonly string[])[];
  },
) {
  try {
    const value = plan();
    return {
      value: { ...value, boundaries: boundaryPairs(value.boundaries) },
    };
  } catch (error) {
    const e = error as Error & { reason?: unknown; flows?: unknown };
    return { error: { message: e.message, reason: e.reason, flows: e.flows } };
  }
}
