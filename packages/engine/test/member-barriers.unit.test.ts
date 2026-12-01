import { expect, it } from "vitest";
import {
  planWrites,
  remainingSettleTimes,
  type NicMembership,
  type WriteState,
} from "../src/index.js";
import { planShape } from "./member-barriers.js";
import { memberMove } from "./member-scale.js";
import { referencePlanWrites } from "./reference/write-plan.js";

// Issue 221: a member-step boundary between groups of network interfaces is
// one barrier instead of one edge per pair (ADR 0024).

const nic1 = (i: number) => "nic1:app-" + String(i).padStart(5, "0");
const nic2 = (i: number) => "nic2:app-" + String(i).padStart(5, "0");
const range = (n: number) => Array.from({ length: n }, (_, i) => i);

it("states the boundary of a tier that moves between two ASGs its NSG references as one barrier", () => {
  const { deployed, target, facts } = memberMove(12, "realistic");
  const plan = planWrites(deployed, target, facts);
  expect(plan.barriers.map((b) => b.id)).toEqual([
    expect.stringMatching(/^barrier:[0-9a-f]{32}$/),
  ]);
  expect(
    plan.barriers.map(({ before, after, wait }) => [before, after, wait]),
  ).toEqual([[range(12).map(nic1), range(12).map(nic2), "settle"]]);
  expect(
    plan.edges.filter(
      (e) => e.before.startsWith("nic1:") && e.after.startsWith("nic2:"),
    ),
  ).toEqual([]);
  expect(plan.steps).toEqual([range(12).map(nic1), range(12).map(nic2)]);
  expect(planShape(plan)).toEqual(
    planShape(referencePlanWrites(deployed, target, facts)),
  );
});

it("keeps a boundary as edges when they list no more writes than a barrier", () => {
  const { deployed, target, facts } = memberMove(2, "realistic");
  const plan = planWrites(deployed, target, facts);
  expect(plan.barriers).toEqual([]);
  expect(
    plan.edges
      .filter((e) => e.before.startsWith("nic1:"))
      .map((e) => [e.before, e.after, e.wait]),
  ).toEqual([
    [nic1(0), nic2(0), "settle"],
    [nic1(0), nic2(1), "settle"],
    [nic1(1), nic2(0), "settle"],
    [nic1(1), nic2(1), "settle"],
  ]);
});

it("gives every Environment of the writes after a boundary its own barrier", () => {
  const { deployed, target, facts } = memberMove(12, "realistic");
  const split = (members: readonly NicMembership[] = []) =>
    members.map((m) =>
      /app-0000[6-9]|app-0001/.test(m.nicId)
        ? { ...m, environmentId: "env2" }
        : m,
    );
  const plan = planWrites(
    { ...deployed, members: split(deployed.members) },
    { ...target, members: split(target.members) },
    facts,
  );
  expect(plan.barriers.map((b) => [b.before.length, b.after]).sort()).toEqual(
    [
      [12, range(6).map(nic2)],
      [12, range(6).map((i) => nic2(i + 6))],
    ].sort(),
  );
  const [a, b] = plan.barriers;
  expect(a?.id).not.toBe(b?.id);
  expect(a?.before).toEqual(b?.before);
  expect(planShape(plan)).toEqual(
    planShape(
      referencePlanWrites(
        { ...deployed, members: split(deployed.members) },
        { ...target, members: split(target.members) },
        facts,
      ),
    ),
  );
});

it("names a barrier by its Environment and the writes before it", () => {
  const { deployed, target, facts } = memberMove(12, "realistic");
  const first = planWrites(deployed, target, facts).barriers;
  expect(planWrites(deployed, target, facts).barriers).toEqual(first);
  const moved = (members: readonly NicMembership[] = []) =>
    members.map((m) =>
      m.nicId === "app-00000" ? { ...m, ips: ["10.1.16.200"] } : m,
    );
  const other = planWrites(
    { ...deployed, members: moved(deployed.members) },
    { ...target, members: moved(target.members) },
    facts,
  ).barriers;
  expect(other).toHaveLength(1);
  expect(other[0]?.id).not.toBe(first[0]?.id);
});

it("waits for a barrier and an edge into the same write", () => {
  // The admins keep asg-admins; a fourth NSG write in app turns the tier's
  // last-step writes into writes behind both the barrier and the NSG.
  const { deployed, target, facts } = memberMove(12, "realistic");
  const app = target.nsgs.find((n) => n.managedNsgId === "app");
  if (!app) throw new Error("No app NSG");
  const changed = {
    ...target,
    nsgs: target.nsgs.map((n) =>
      n === app ? { ...app, inbound: app.inbound.slice(1) } : n,
    ),
  };
  const plan = planWrites(deployed, changed, facts);
  expect(plan.barriers).toHaveLength(1);
  expect(plan.steps).toEqual([
    range(12).map(nic1),
    ["nsg:app"],
    range(12).map(nic2),
  ]);
  expect(planShape(plan)).toEqual(
    planShape(referencePlanWrites(deployed, changed, facts)),
  );
});

it("lets a later plan wait a Settle time after a recent barrier, as after the writes before it", () => {
  const { deployed, target, facts } = memberMove(2, "realistic");
  const succeededAt = new Date("2026-12-01T00:00:00Z");
  const recent = [
    {
      id: "barrier:" + "0".repeat(32),
      previous: null,
      confirmedAt: succeededAt,
      succeededAt,
    },
  ];
  const waits = remainingSettleTimes(deployed, target, facts, recent, 10, 30);
  const writes = planWrites(deployed, target, facts).writes;
  expect([...waits.keys()].sort()).toEqual(writes.map((w) => w.id).sort());
  expect(new Set(waits.values())).toEqual(
    new Set([succeededAt.getTime() + 10_000]),
  );
});

// Issue 230: the NSG writes a member step holds back wait for the first-step
// writes, and hold back the last-step writes, through barriers too.

const spoke = (i: number) => "nsg:spoke-" + String(i);

it("states the NSG writes a member step holds back as barriers on both sides", () => {
  const { deployed, target, facts } = memberMove(12, "realistic", "", 3);
  const plan = planWrites(deployed, target, facts);
  expect(
    plan.barriers
      .map(({ before, after, wait }) => [before, after, wait])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  ).toEqual(
    [
      [range(12).map(nic1), range(3).map(spoke), "settle"],
      [range(3).map(spoke), range(12).map(nic2), "settle"],
      [range(12).map(nic1), range(12).map(nic2), "settle"],
    ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  );
  expect(plan.edges).toEqual([]);
  expect(new Set(plan.barriers.map((b) => b.id)).size).toBe(3);
  expect(plan.steps).toEqual([
    range(12).map(nic1),
    range(3).map(spoke),
    range(12).map(nic2),
  ]);
  expect(planShape(plan)).toEqual(
    planShape(referencePlanWrites(deployed, target, facts)),
  );
});

it("waits the private endpoint Settle time behind held NSG writes of private endpoint subnets", () => {
  const { deployed, target, facts } = memberMove(12, "realistic", "", 3);
  const endpoints = (subnets: WriteState["subnets"]) =>
    subnets.map((s) =>
      /spoke-[01]$/.test(s.subnetId) ? { ...s, hasPrivateEndpoint: true } : s,
    );
  const before = { ...deployed, subnets: endpoints(deployed.subnets) },
    after = { ...target, subnets: endpoints(target.subnets) };
  const plan = planWrites(before, after, facts);
  expect(
    plan.barriers.flatMap(({ before, after, wait }) =>
      before[0]?.startsWith("nsg:") ? [[before, after, wait]] : [],
    ),
  ).toEqual([
    [[spoke(0), spoke(1)], range(12).map(nic2), "privateEndpointSettle"],
  ]);
  // One NSG before twelve writes lists no more writes as edges.
  expect(plan.edges.map((e) => [e.before, e.after, e.wait])).toEqual(
    range(12).map((i) => [spoke(2), nic2(i), "settle"]),
  );
  expect(planShape(plan)).toEqual(
    planShape(referencePlanWrites(before, after, facts)),
  );
});

it("names a barrier after held NSG writes by what they write, so a Version that changes them plans another one", () => {
  const { deployed, target, facts } = memberMove(12, "realistic", "", 3);
  const port = (from: number) => ({
    ...target,
    nsgs: target.nsgs.map((n) =>
      n.managedNsgId.startsWith("spoke-")
        ? {
            ...n,
            inbound: n.inbound.map((r) =>
              r.name === "web-api"
                ? { ...r, destinationPorts: { from, to: from } }
                : r,
            ),
          }
        : n,
    ),
  });
  const ids = (state: WriteState) =>
    planWrites(deployed, state, facts).barriers.map((b) => [
      b.before[0]?.slice(0, 4),
      b.after[0]?.slice(0, 4),
      b.id,
    ]);
  const [first, second] = [ids(port(8443)), ids(port(9443))];
  expect(first.map(([before, after]) => [before, after])).toEqual(
    second.map(([before, after]) => [before, after]),
  );
  for (const [index, [before, , id]] of first.entries())
    if (before === "nsg:") expect(second[index]?.[2]).not.toBe(id);
    else expect(second[index]?.[2]).toBe(id);
  expect(first.filter(([before]) => before === "nsg:")).toHaveLength(1);
});
