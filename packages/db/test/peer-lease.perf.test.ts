import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { sql, type Kysely } from "kysely";
import { expect, it } from "vitest";
import {
  dueArmDeployments,
  dueArmDeploymentsQuery,
  endedDeploymentsQuery,
  localWorkQuery,
  migrate,
  openDatabase,
} from "../src/index.js";
import type { Database } from "../src/index.js";
import { onlyPeerWork } from "../src/arm-write-waits.js";
import { seed, skewVersions, type Scenario } from "./peer-lease-fixture.js";

// Issues 235 and 250. Run with
// `NSGFW_BENCH=1 DATABASE_URL=… pnpm exec vitest run --project perf peer-lease.perf`;
// the rows go to NSGFW_BENCH_OUT as JSON. Each scenario seeds a fresh schema:
// the Deployment of the writes after one member-step barrier in Environment
// peer, the writes before it in Environment own, and optionally older
// Versions of those writes in own. A waiting Deployment measures the peer
// lease check, a running one the worker's check whether its writes have
// ended. The skew scenarios add many small Deployments in other
// Environments, so the measured one is much larger than the average the
// planner estimates from; without statistics they never run analyze.
// NSGFW_BENCH_ONLY selects scenarios by a regular expression on their name.
const runs = Number(process.env.NSGFW_BENCH_RUNS ?? 3);
const afters = Number(process.env.NSGFW_BENCH_AFTERS ?? 2000);
const befores = Number(process.env.NSGFW_BENCH_BEFORES ?? 2000);
const history = Number(process.env.NSGFW_BENCH_HISTORY ?? 20000);
const skews = (process.env.NSGFW_BENCH_SKEW ?? "5000,20000")
  .split(",")
  .filter(Boolean)
  .map(Number);
const waitingMany = Number(process.env.NSGFW_BENCH_WAITING ?? 100);
const only = new RegExp(process.env.NSGFW_BENCH_ONLY ?? "");

const scenarios: Scenario[] = [
  { name: "held", held: true, befores: 1, afters, history: 0 },
  { name: "waiting", held: false, befores: 1, afters, history: 0 },
  { name: "waiting-befores", held: false, befores, afters, history: 0 },
  { name: "waiting-history", held: false, befores, afters, history },
  {
    name: "running-held",
    held: true,
    befores: 1,
    afters,
    history: 0,
    running: { failed: false },
  },
  {
    name: "running-held-failed",
    held: true,
    befores: 1,
    afters,
    history: 0,
    running: { failed: true },
  },
]
  .map((s) => ({ ...s, statistics: true }))
  .concat(
    skews.flatMap((size) =>
      [true, false].flatMap((statistics) => {
        const suffix = `-${String(size)}-${statistics ? "analyzed" : "nostats"}`;
        return [
          {
            name: "skew-waiting" + suffix,
            held: false,
            befores: 1,
            afters: size,
            history: 0,
            skew: true,
            statistics,
          },
          {
            name: "skew-running-failed" + suffix,
            held: false,
            befores: 1,
            afters: size,
            history: 0,
            running: { failed: true },
            skew: true,
            statistics,
          },
          {
            name: "skew-held-waiting" + suffix,
            held: true,
            befores: 1,
            afters: size,
            history: 0,
            skew: true,
            statistics,
          },
          {
            name: "skew-held-running-failed" + suffix,
            held: true,
            befores: 1,
            afters: size,
            history: 0,
            running: { failed: true },
            skew: true,
            statistics,
          },
        ];
      }),
    ),
    waitingMany
      ? [true, false].map((statistics) => ({
          name: `scheduler-${String(waitingMany)}x${String(afters)}-${statistics ? "analyzed" : "nostats"}`,
          held: false,
          befores: 1,
          afters,
          history: 0,
          waiting: waitingMany,
          statistics,
        }))
      : [],
  )
  .filter((s) => only.test(s.name));

function median(times: number[]) {
  const sorted = [...times].sort((a, b) => a - b);
  return Math.round(sorted[Math.floor((sorted.length - 1) / 2)] ?? 0);
}

it("decides the peer lease in time linear in the writes of the Environment", async () => {
  if (!process.env.DATABASE_URL)
    throw new Error("DATABASE_URL required for the peer lease benchmark.");
  const rows: Record<string, unknown>[] = [];
  for (const scenario of scenarios) {
    const url = new URL(process.env.DATABASE_URL);
    const root = openDatabase(url.href, "migrate");
    const schema = "lease_" + randomUUID().replaceAll("-", "");
    url.searchParams.set("options", "-c search_path=" + schema);
    // Without the runtime's statement timeout, so a slow check is measured
    // rather than cancelled; the runtime pool below shows whether it fits.
    const db = openDatabase(url.href, "migrate"),
      runtime = openDatabase(url.href);
    try {
      await root.schema.createSchema(schema).execute();
      await migrate(db);
      const { tenant, peer, peers, version } = await seed(db, scenario);
      const { running, waiting } = scenario;
      // The worker's check whether the writes of its running Deployment have
      // ended, or the scheduler's peer lease check.
      const sweep = async (pool: Kysely<Database>) => {
        if (!running)
          return (await dueArmDeployments(pool, tenant)).map((e) => e.id);
        const { rows: ended } = await endedDeploymentsQuery(
          tenant,
          peer,
        ).execute(pool);
        return ended.map((e) => [e.version, e.failure]);
      };
      const withinTimeout = await sweep(runtime).then(
        () => true,
        () => false,
      );
      // With many waiting Deployments, the scheduler checks each in a
      // statement of its own; one of them is measured.
      const query = running
        ? endedDeploymentsQuery(tenant, peer)
        : waiting
          ? localWorkQuery(tenant, peer, version)
          : sql`select ${onlyPeerWork(tenant)} as only from arm_deployment d where d.environment_id=${peer} and d.version=${version}`;
      if (!running)
        expect(
          Object.values(
            (await sql<Record<string, boolean>>`${query}`.execute(db))
              .rows[0] ?? {},
          ),
        ).toEqual([!waiting]);
      if (process.env.NSGFW_BENCH_PLANS) {
        const { rows: lines } = await sql<{
          "QUERY PLAN": string;
        }>`explain (analyze, buffers) ${query}`.execute(db);
        writeFileSync(
          `${process.env.NSGFW_BENCH_PLANS}/${scenario.name}.txt`,
          lines.map((l) => l["QUERY PLAN"]).join("\n"),
        );
        if (waiting) {
          const { rows: due } = await sql<{
            "QUERY PLAN": string;
          }>`explain (analyze, buffers) ${dueArmDeploymentsQuery(tenant)}`.execute(
            db,
          );
          writeFileSync(
            `${process.env.NSGFW_BENCH_PLANS}/${scenario.name}-due.txt`,
            due.map((l) => l["QUERY PLAN"]).join("\n"),
          );
        }
      }
      const planning: number[] = [],
        execution: number[] = [],
        jit: number[] = [],
        cost: number[] = [],
        due: number[] = [];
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
        }>`explain (analyze, format json) ${query}`.execute(db);
        const result = plan?.["QUERY PLAN"][0];
        planning.push(result?.["Planning Time"] ?? 0);
        execution.push(result?.["Execution Time"] ?? 0);
        jit.push(result?.JIT?.Timing.Total ?? 0);
        cost.push(result?.Plan["Total Cost"] ?? 0);
        const start = performance.now();
        const outcome = await sweep(db);
        due.push(performance.now() - start);
        // Only the failure ends the Deployment; the held writes alone do not.
        if (running)
          expect(outcome).toEqual(
            running.failed ? [[version, "ARM write failed."]] : [],
          );
        else expect(outcome.filter((id) => peers.includes(id))).toEqual([]);
      }
      // The scheduler's query of the Environments with other work, which
      // grows with the writes of the tenant too.
      const {
        rows: [scheduler],
      } = await sql<{
        "QUERY PLAN": [
          {
            Plan: { "Total Cost": number };
            "Execution Time": number;
            JIT?: { Timing: { Total: number } };
          },
        ];
      }>`explain (analyze, format json) ${dueArmDeploymentsQuery(tenant)}`.execute(
        db,
      );
      const row = {
        scenario: scenario.name,
        befores: scenario.befores,
        afters: scenario.afters,
        history: scenario.history,
        ...(scenario.skew && { otherWrites: 200 * (skewVersions - 1) * 10 }),
        ...(waiting && { waiting }),
        statistics: scenario.statistics,
        query: running
          ? "endedDeploymentsQuery"
          : waiting
            ? "localWorkQuery"
            : "onlyPeerWork",
        cost: median(cost),
        dueCost: scheduler?.["QUERY PLAN"][0].Plan["Total Cost"] ?? 0,
        dueExecutionMs: Math.round(
          scheduler?.["QUERY PLAN"][0]["Execution Time"] ?? 0,
        ),
        dueJitMs: Math.round(
          scheduler?.["QUERY PLAN"][0].JIT?.Timing.Total ?? 0,
        ),
        planningMs: median(planning),
        executionMs: median(execution),
        jitMs: median(jit),
        [running ? "sweepMs" : "dueMs"]: median(due),
        withinTimeout,
      };
      console.log(JSON.stringify(row));
      rows.push(row);
    } finally {
      await runtime.destroy();
      await db.destroy();
      await root.schema.dropSchema(schema).cascade().execute();
      await root.destroy();
    }
  }
  if (process.env.NSGFW_BENCH_OUT)
    writeFileSync(process.env.NSGFW_BENCH_OUT, JSON.stringify(rows, null, 2));
  // Each check fits the runtime's statement timeout, and its plan stays
  // below the cost at which PostgreSQL compiles it with JIT. So does the
  // scheduler's query of other work, except with many waiting writes and
  // statistics: its look for writes in flight reads all writes of each
  // Environment (MEASURE.md, issue 250).
  expect(rows.filter((r) => !r.withinTimeout).map((r) => r.scenario)).toEqual(
    [],
  );
  const url = new URL(process.env.DATABASE_URL);
  const root = openDatabase(url.href, "migrate");
  try {
    const {
      rows: [setting],
    } = await sql<{
      cost: number;
    }>`select current_setting('jit_above_cost')::float8 as cost`.execute(root);
    expect(
      rows
        .filter(
          (r) =>
            Math.max(
              Number(r.cost),
              r.waiting && r.statistics ? 0 : Number(r.dueCost),
            ) >= (setting?.cost ?? 0),
        )
        .map((r) => r.scenario),
    ).toEqual([]);
  } finally {
    await root.destroy();
  }
});
