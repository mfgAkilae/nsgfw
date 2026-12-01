import { writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { isDeepStrictEqual } from "node:util";
import { expect, it } from "vitest";
import { planMemberSteps, planWrites } from "../src/index.js";
import { memberMove, type RuleSet } from "./member-scale.js";
import { referencePlanMemberSteps } from "./reference/member-steps.js";

// Issue 209. Run with
// `NSGFW_BENCH=1 pnpm exec vitest run --project perf member-steps.perf`;
// the rows go to NSGFW_BENCH_OUT as JSON. NSGFW_BENCH_REFERENCE=1 also times
// the planner before issue 209 and checks that it returns the same plan.
const list = (name: string, fallback: string) =>
  (process.env[name] ?? fallback).split(",").filter(Boolean);
const sizes = list("NSGFW_BENCH_SIZES", "200,1000,2000").map(Number);
const rulesets = list(
  "NSGFW_BENCH_RULES",
  "trivial,realistic,fallback",
) as RuleSet[];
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

it("measures member-step planning for network interfaces that move between Managed ASGs", () => {
  const rows: Record<string, unknown>[] = [];
  for (const rules of rulesets) {
    let referenceCapped = false;
    for (const nics of sizes) {
      const { deployed, target, facts, input } = memberMove(nics, rules);
      const planner = median(() => planMemberSteps(input));
      const total = median(() => planWrites(deployed, target, facts));
      let referenceMs: number | null = null;
      if (reference && !referenceCapped) {
        const old = median(() => referencePlanMemberSteps(input));
        referenceMs = old.ms;
        referenceCapped = old.ms > capMs;
        expect(isDeepStrictEqual(old.result, planner.result)).toBe(true);
      }
      expect(
        total.result.writes.filter((w) => w.kind === "updateNic").length,
      ).toBeGreaterThanOrEqual(nics);
      rows.push({
        rules,
        nics,
        plannerMs: planner.ms,
        referencePlannerMs: referenceMs,
        planWritesMs: total.ms,
        writes: total.result.writes.length,
        edges: total.result.edges.length,
        boundaries: planner.result.boundaries.length,
      });
    }
  }
  if (process.env.NSGFW_BENCH_OUT)
    writeFileSync(process.env.NSGFW_BENCH_OUT, JSON.stringify(rows, null, 2));
});
