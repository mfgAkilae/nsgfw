import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import { dbTestFiles, parseShard, workerPorts } from "./vitest.db-shards.ts";

const shard = parseShard(process.env.DB_SHARD);
const ports = shard ? workerPorts(process.env.DB_WORKER_PORTS) : [];

// Both files wait for real timers (a heartbeat and a cron tick). Start
// those waits alongside the larger suites, even when the files are small.
class DbSequencer extends BaseSequencer {
  override async sort(files: TestSpecification[]) {
    const sorted = await super.sort(files);
    for (const name of ["job-heartbeat", "audit-verification"]) {
      const index = sorted.findIndex((file) =>
        file.moduleId.endsWith(`/${name}.db.test.ts`),
      );
      if (index > 0) sorted.unshift(...sorted.splice(index, 1));
    }
    return sorted;
  }
}

export default defineConfig({
  test: {
    ...(ports.length > 1 ? { sequence: { sequencer: DbSequencer } } : {}),
    projects: [
      {
        test: {
          name: "unit",
          include: ["{apps,packages}/**/*.unit.test.ts", "*.unit.test.ts"],
        },
      },
      {
        test: {
          name: "db",
          include: shard
            ? dbTestFiles(shard)
            : ["{apps,packages}/**/*.db.test.ts"],
          fileParallelism: ports.length > 1,
          maxWorkers: ports.length || 1,
          // Concurrent integration tests can exceed Vitest's 5s default on
          // shared CPUs. Keep explicit test deadlines and SQL limits intact.
          ...(ports.length > 1 ? { testTimeout: 15_000 } : {}),
          ...(shard ? { runner: "./vitest.db-shard-runner.ts" } : {}),
        },
      },
      {
        test: { name: "azure", include: ["packages/azure/**/*.azure.test.ts"] },
      },
      // Benchmarks run for minutes, so only when asked for.
      ...(process.env.NSGFW_BENCH === "1"
        ? [
            {
              test: {
                name: "perf",
                include: ["packages/**/*.perf.test.ts"],
                testTimeout: 0,
              },
            },
          ]
        : []),
    ],
  },
});
