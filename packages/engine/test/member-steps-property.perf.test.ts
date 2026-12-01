import { writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { expect, it } from "vitest";
import { planMemberSteps } from "../src/index.js";
import { outcome, randomMemberStep } from "./member-steps-random.js";
import { referencePlanMemberSteps } from "./reference/member-steps.js";

// Issue 209. Run with
// `NSGFW_BENCH=1 pnpm exec vitest run --project perf member-steps-property`.
// NSGFW_FUZZ_FROM and NSGFW_FUZZ_SEEDS choose the seeds, by default those
// after the unit test's. NSGFW_FUZZ_WIDE=1 adds steps in which every interface
// changes seven ASGs; each takes seconds. The tally goes to NSGFW_FUZZ_OUT
// as JSON.
const from = Number(process.env.NSGFW_FUZZ_FROM ?? 1001);
const seeds = Number(process.env.NSGFW_FUZZ_SEEDS ?? 2000);
const wide = process.env.NSGFW_FUZZ_WIDE === "1";

it("plans many random member steps exactly as the planner before issue 209", () => {
  const tally: Record<string, number> = {};
  const differing: number[] = [];
  for (let seed = from; seed < from + seeds; seed++) {
    const { input } = randomMemberStep(seed, { wide });
    const grouped = outcome(() => planMemberSteps(input));
    const reference = outcome(() => referencePlanMemberSteps(input));
    if (!isDeepStrictEqual(grouped, reference)) differing.push(seed);
    const kind =
      "error" in reference
        ? typeof reference.error.reason === "string"
          ? reference.error.reason
          : reference.error.message
        : "planned";
    tally[kind] = (tally[kind] ?? 0) + 1;
  }
  if (process.env.NSGFW_FUZZ_OUT)
    writeFileSync(
      process.env.NSGFW_FUZZ_OUT,
      JSON.stringify({ from, seeds, wide, tally, differing }, null, 2),
    );
  expect(differing).toEqual([]);
});
