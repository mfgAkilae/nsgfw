/// <reference types="vite/client" />
import { isDeepStrictEqual } from "node:util";
import { afterAll, expect, it, vi } from "vitest";
import type * as MemberSteps from "../src/member-steps.js";

// Issue 209: every engine example that plans member steps runs again here,
// with the grouped planner checked against the planner before issue 209.
const calls = vi.hoisted(() => ({ total: 0, differing: [] as string[] }));

vi.mock("../src/member-steps.js", async (importOriginal) => {
  const actual = await importOriginal<typeof MemberSteps>();
  const { referencePlanMemberSteps } =
    await import("./reference/member-steps.js");
  const run =
    (plan: (input: MemberSteps.MemberStepInput) => unknown) =>
    (input: MemberSteps.MemberStepInput) => {
      try {
        return { value: plan(input) };
      } catch (error) {
        return { error };
      }
    };
  const shape = (outcome: { value?: unknown; error?: unknown }) =>
    "error" in outcome
      ? {
          message: (outcome.error as Error).message,
          reason: (outcome.error as { reason?: unknown }).reason,
          flows: (outcome.error as { flows?: unknown }).flows,
        }
      : outcome.value;
  return {
    ...actual,
    planMemberSteps(input: MemberSteps.MemberStepInput) {
      const grouped = run(actual.planMemberSteps)(input);
      const reference = run(referencePlanMemberSteps)(input);
      calls.total++;
      if (
        "error" in grouped !== "error" in reference ||
        !isDeepStrictEqual(shape(grouped), shape(reference))
      )
        calls.differing.push(expect.getState().currentTestName ?? "");
      if ("error" in grouped) throw grouped.error;
      return grouped.value;
    },
  };
});

// Only the tests of these files plan member steps; the others run once.
import.meta.glob(
  ["./member-steps.unit.test.ts", "./preview-member-writes.unit.test.ts"],
  { eager: true },
);

afterAll(() => {
  expect(calls.differing).toEqual([]);
});

it("plans every engine example with member steps as the planner before issue 209 did", () => {
  expect(calls.total).toBeGreaterThanOrEqual(13);
  expect(calls.differing).toEqual([]);
});
