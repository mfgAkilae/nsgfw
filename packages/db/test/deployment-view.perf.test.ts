import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { sql } from "kysely";
import { expect, it } from "vitest";
import {
  deploymentDetail,
  deploymentDetailQuery,
  migrate,
  openDatabase,
} from "../src/index.js";
import {
  barrierViewer as viewer,
  seedBarrierView as seed,
  type BarrierView,
} from "./barrier-view-seed.js";

// Issue 247. Run with
// `NSGFW_BENCH=1 DATABASE_URL=… pnpm exec vitest run --project perf deployment-view.perf`;
// the rows go to NSGFW_BENCH_OUT as JSON. Each size and setup seeds a fresh
// schema: a member-step barrier in Environment peer with the given number of
// network interface writes after it, and as many writes before it in
// Environment own. The test reads the Deployment view of both Environments,
// with JIT on and off, with and without statistics.
const runs = Number(process.env.NSGFW_BENCH_RUNS ?? 3);
const sizes = (process.env.NSGFW_BENCH_SIDES ?? "500,2000")
  .split(",")
  .map(Number);

interface Scenario extends BarrierView {
  name: string;
}
const scenarios: Scenario[] = sizes.flatMap((sides) =>
  [false, true].flatMap((held) =>
    [true, false].map((analyzed) => ({
      name: held ? "held" : "waiting",
      held,
      sides,
      analyzed,
    })),
  ),
);

function median(times: number[]) {
  const sorted = [...times].sort((a, b) => a - b);
  return Math.round(sorted[Math.floor((sorted.length - 1) / 2)] ?? 0);
}

it("reads the Deployment view of thousands of member writes within the runtime's timeout", async () => {
  if (!process.env.DATABASE_URL)
    throw new Error("DATABASE_URL required for the Deployment view benchmark.");
  const rows: {
    scenario: string;
    sides: number;
    view: string;
    cost: number;
    withinTimeout: boolean;
  }[] = [];
  for (const scenario of scenarios) {
    const url = new URL(process.env.DATABASE_URL);
    const root = openDatabase(url.href, "migrate");
    const schema = "view_" + randomUUID().replaceAll("-", "");
    const options = (jit: boolean) => {
      const at = new URL(url.href);
      // A runaway plan fails at the temp file limit instead of filling the
      // disk of the database host.
      at.searchParams.set(
        "options",
        [
          at.searchParams.get("options"),
          `-c search_path=${schema}`,
          `-c jit=${jit ? "on" : "off"}`,
          "-c temp_file_limit=1GB",
        ]
          .filter(Boolean)
          .join(" "),
      );
      return at.href;
    };
    const db = openDatabase(options(true), "migrate");
    try {
      await root.schema.createSchema(schema).execute();
      await migrate(db);
      const { tenant, own, peer, version } = await seed(db, scenario);
      for (const jit of [true, false]) {
        // Without the runtime's statement timeout, so a slow read is measured
        // rather than cancelled; the runtime pool shows whether it fits.
        const measuring = openDatabase(options(jit), "migrate"),
          runtime = openDatabase(options(jit));
        try {
          for (const [side, environmentId] of [
            ["own", own],
            ["peer", peer],
          ] as const) {
            const key = { environmentId, version };
            const withinTimeout = await deploymentDetail(
              runtime,
              tenant,
              viewer,
              key,
            ).then(
              () => true,
              () => false,
            );
            const query = deploymentDetailQuery(tenant, viewer, key);
            if (process.env.NSGFW_BENCH_PLANS) {
              const { rows: lines } = await sql<{
                "QUERY PLAN": string;
              }>`explain (analyze, buffers) ${query}`.execute(measuring);
              writeFileSync(
                `${process.env.NSGFW_BENCH_PLANS}/${scenario.name}-${String(scenario.sides)}-${scenario.analyzed ? "analyzed" : "fresh"}-jit-${jit ? "on" : "off"}-${side}.txt`,
                lines.map((l) => l["QUERY PLAN"]).join("\n"),
              );
            }
            const planning: number[] = [],
              execution: number[] = [],
              jitMs: number[] = [],
              cost: number[] = [],
              read: number[] = [];
            for (let i = 0; i < runs; i++) {
              const {
                rows: [plan],
              } = await sql<{
                "QUERY PLAN": [
                  {
                    Plan: { "Total Cost": number };
                    "Planning Time": number;
                    "Execution Time": number;
                    JIT?: { Timing: { Total: number } };
                  },
                ];
              }>`explain (analyze, format json) ${query}`.execute(measuring);
              const result = plan?.["QUERY PLAN"][0];
              planning.push(result?.["Planning Time"] ?? 0);
              execution.push(result?.["Execution Time"] ?? 0);
              jitMs.push(result?.JIT?.Timing.Total ?? 0);
              cost.push(result?.Plan["Total Cost"] ?? 0);
              const start = performance.now();
              const view = await deploymentDetail(
                measuring,
                tenant,
                viewer,
                key,
              );
              read.push(performance.now() - start);
              expect(view?.writes).toHaveLength(
                side === "own" ? scenario.sides : scenario.sides + 1,
              );
            }
            const row = {
              scenario: scenario.name,
              sides: scenario.sides,
              statistics: scenario.analyzed,
              jit,
              view: side,
              cost: median(cost),
              planningMs: median(planning),
              executionMs: median(execution),
              jitMs: median(jitMs),
              readMs: median(read),
              withinTimeout,
            };
            console.log(JSON.stringify(row));
            rows.push(row);
          }
        } finally {
          await runtime.destroy();
          await measuring.destroy();
        }
      }
    } finally {
      await db.destroy();
      await root.schema.dropSchema(schema).cascade().execute();
      await root.destroy();
    }
  }
  if (process.env.NSGFW_BENCH_OUT)
    writeFileSync(process.env.NSGFW_BENCH_OUT, JSON.stringify(rows, null, 2));
  // Each read fits the runtime's statement timeout, and its plan stays below
  // the cost at which PostgreSQL compiles it with JIT.
  expect(
    rows
      .filter((r) => !r.withinTimeout)
      .map((r) => `${r.scenario}-${String(r.sides)}-${r.view}`),
  ).toEqual([]);
  const root = openDatabase(process.env.DATABASE_URL, "migrate");
  try {
    const {
      rows: [setting],
    } = await sql<{
      cost: number;
    }>`select current_setting('jit_above_cost')::float8 as cost`.execute(root);
    expect(
      rows
        .filter((r) => r.cost >= (setting?.cost ?? 0))
        .map((r) => `${r.scenario}-${String(r.sides)}-${r.view}`),
    ).toEqual([]);
  } finally {
    await root.destroy();
  }
});
