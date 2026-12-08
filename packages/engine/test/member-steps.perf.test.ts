import { writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { isDeepStrictEqual } from "node:util";
import { expect, it } from "vitest";
import { planMemberSteps, planWrites } from "../src/index.js";
import { writeOutcome } from "./member-barriers.js";
import { azureNics, memberMove, type RuleSet } from "./member-scale.js";
import { outcome } from "./member-steps-random.js";
import { referencePlanMemberSteps } from "./reference/member-steps.js";
import { referencePlanWrites } from "./reference/write-plan.js";

// Issue 209. Run with
// `NSGFW_BENCH=1 pnpm exec vitest run --project perf member-steps.perf`;
// the rows go to NSGFW_BENCH_OUT as JSON. NSGFW_BENCH_REFERENCE=1 also times
// the planner before issue 209 and checks that it returns the same plan, and
// that the write plan orders as before issue 221. Issue 221: interface IDs are
// Azure resource IDs, and each row has the size of the plan as JSON and the
// edges its barriers stand for. Issue 230: NSGFW_BENCH_NSGS lists counts of
// spoke NSGs in the same VNet that change along, each a row of its own.
const list = (name: string, fallback: string) =>
  (process.env[name] ?? fallback).split(",").filter(Boolean);
const sizes = list("NSGFW_BENCH_SIZES", "200,1000,2000").map(Number);
const rulesets = list(
  "NSGFW_BENCH_RULES",
  "trivial,realistic,fallback",
) as RuleSet[];
const changedNsgs = list("NSGFW_BENCH_NSGS", "0").map(Number);
const capMs = Number(process.env.NSGFW_BENCH_CAP_MS ?? 120_000);
const runs = Number(process.env.NSGFW_BENCH_RUNS ?? 3);
const reference = process.env.NSGFW_BENCH_REFERENCE === "1";

function median<T>(run: () => T) {
  const times: number[] = [];
  let result: T | undefined;
  for (let i = 0; i < runs; i++) {
    const start = performance.now();
    result = run();
    times.push(performance.now() - start);
    if ((times[i] ?? 0) > capMs) break;
  }
  times.sort((a, b) => a - b);
  return {
    ms: Math.round(times[Math.floor((times.length - 1) / 2)] ?? 0),
    result: result as T,
  };
}

/** Bytes the plan's barriers would take as one JSON edge per pair. */
function expandedEdgeBytes(plan: ReturnType<typeof planWrites>) {
  const edge = (before: string, after: string) =>
    JSON.stringify({ before, after, wait: "settle", crossings: [] }).length + 1;
  let bytes = 0;
  for (const { before, after } of plan.barriers) {
    const fixed = edge("", "");
    const lengths = (ids: readonly string[]) =>
      ids.reduce((sum, id) => sum + JSON.stringify(id).length - 2, 0);
    bytes +=
      before.length * after.length * fixed +
      after.length * lengths(before) +
      before.length * lengths(after);
  }
  return bytes;
}

it("measures member-step planning for network interfaces that move between Managed ASGs", () => {
  const rows: Record<string, unknown>[] = [];
  for (const rules of rulesets)
    for (const nsgs of changedNsgs) {
      let referenceCapped = false;
      for (const nics of sizes) {
        const { deployed, target, facts, input } = memberMove(
          nics,
          rules,
          azureNics,
          nsgs,
        );
        const planner = median(() => planMemberSteps(input));
        const total = median(() => planWrites(deployed, target, facts));
        const json = median(() => JSON.stringify(total.result));
        let referenceMs: number | null = null;
        let referencePlanMs: number | null = null;
        if (reference && !referenceCapped) {
          const old = median(() => referencePlanMemberSteps(input));
          referenceMs = old.ms;
          referenceCapped = old.ms > capMs;
          expect(
            isDeepStrictEqual(
              outcome(() => old.result),
              outcome(() => planner.result),
            ),
          ).toBe(true);
          const plan = median(() =>
            writeOutcome(() => referencePlanWrites(deployed, target, facts)),
          );
          referencePlanMs = plan.ms;
          expect(
            isDeepStrictEqual(
              plan.result,
              writeOutcome(() => total.result),
            ),
          ).toBe(true);
        }
        expect(
          total.result.writes.filter((w) => w.kind === "updateNic").length,
        ).toBeGreaterThanOrEqual(nics);
        const barrierEdges = total.result.barriers.reduce(
          (sum, b) => sum + b.before.length * b.after.length,
          0,
        );
        rows.push({
          rules,
          nics,
          nsgs,
          plannerMs: planner.ms,
          referencePlannerMs: referenceMs,
          planWritesMs: total.ms,
          referencePlanWritesMs: referencePlanMs,
          jsonMs: json.ms,
          planBytes: json.result.length,
          writes: total.result.writes.length,
          edges: total.result.edges.length,
          barriers: total.result.barriers.length,
          barrierEdges,
          barrierEdgeBytes: expandedEdgeBytes(total.result),
        });
      }
    }
  if (process.env.NSGFW_BENCH_OUT)
    writeFileSync(process.env.NSGFW_BENCH_OUT, JSON.stringify(rows, null, 2));
});
