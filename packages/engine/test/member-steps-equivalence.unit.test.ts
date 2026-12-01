/// <reference types="vite/client" />
import { isDeepStrictEqual } from "node:util";
import { afterAll, expect, it, vi } from "vitest";
import type * as MemberSteps from "../src/member-steps.js";
import type * as WritePlan from "../src/write-plan.js";

// Issue 209: every engine example that plans member steps runs again here,
// with the grouped planner checked against the planner before issue 209.
// Issue 221: every write plan of those examples is checked against the write
// plan before issue 221, with each barrier expanded into its edges.
// The reference planners make the case above 4,096 combinations take about
// 5 s in CI. The imported tests take their timeout when they are defined,
// before the body of this file runs.
vi.hoisted(() => {
  vi.setConfig({ testTimeout: 60_000 });
});
const calls = vi.hoisted(() => ({
  total: 0,
  differing: [] as string[],
  plans: 0,
  barriers: 0,
  differingPlans: [] as string[],
}));

vi.mock("../src/member-steps.js", async (importOriginal) => {
  const actual = await importOriginal<typeof MemberSteps>();
  const { referencePlanMemberSteps } =
    await import("./reference/member-steps.js");
  const { boundaryPairs } = await import("./member-barriers.js");
  const outcome = (
    plan: () => { boundaries: Parameters<typeof boundaryPairs>[0] },
  ) => {
    try {
      const value = plan();
      return {
        value: { ...value, boundaries: boundaryPairs(value.boundaries) },
      };
    } catch (error) {
      const e = error as Error & { reason?: unknown; flows?: unknown };
      return {
        error: { message: e.message, reason: e.reason, flows: e.flows },
      };
    }
  };
  return {
    ...actual,
    planMemberSteps(input: MemberSteps.MemberStepInput) {
      const grouped = outcome(() => actual.planMemberSteps(input));
      const reference = outcome(() => referencePlanMemberSteps(input));
      calls.total++;
      if (!isDeepStrictEqual(grouped, reference))
        calls.differing.push(expect.getState().currentTestName ?? "");
      return actual.planMemberSteps(input);
    },
  };
});

vi.mock("../src/write-plan.js", async (importOriginal) => {
  const actual = await importOriginal<typeof WritePlan>();
  const { referencePlanWrites } = await import("./reference/write-plan.js");
  const { writeOutcome } = await import("./member-barriers.js");
  return {
    ...actual,
    planWrites(...args: Parameters<typeof WritePlan.planWrites>) {
      const plan = writeOutcome(() => actual.planWrites(...args));
      const reference = writeOutcome(() => referencePlanWrites(...args));
      if (args[0].members && args[1].members) calls.plans++;
      if (!isDeepStrictEqual(plan, reference))
        calls.differingPlans.push(expect.getState().currentTestName ?? "");
      const result = actual.planWrites(...args);
      calls.barriers += result.barriers.length;
      return result;
    },
  };
});

// Only the tests of these files plan member steps; the others run once.
import.meta.glob(
  [
    "./member-steps.unit.test.ts",
    "./preview-member-writes.unit.test.ts",
    "./member-barriers.unit.test.ts",
  ],
  { eager: true },
);

afterAll(() => {
  expect(calls.differing).toEqual([]);
  expect(calls.differingPlans).toEqual([]);
});

it("plans every engine example with member steps as the planner before issue 209 did", () => {
  expect(calls.total).toBeGreaterThanOrEqual(13);
  expect(calls.differing).toEqual([]);
});

it("orders every engine example with member steps as the write plan before issue 221 did", () => {
  expect(calls.plans).toBeGreaterThanOrEqual(13);
  expect(calls.barriers).toBeGreaterThan(0);
  expect(calls.differingPlans).toEqual([]);
});
