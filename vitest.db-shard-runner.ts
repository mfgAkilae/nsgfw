import { relative } from "node:path";
import { TestRunner, type RunnerTestFile } from "vitest";
import {
  buildsSchemaPerTest,
  parseShard,
  sliceTests,
  workerDatabase,
  workerPorts,
} from "./vitest.db-shards.ts";

export default class DbShardRunner extends TestRunner {
  onBeforeCollect() {
    // Fixtures open their pools at import time.
    const ports = workerPorts(process.env.DB_WORKER_PORTS);
    if (ports.length)
      process.env.DATABASE_URL = workerDatabase(
        process.env.DATABASE_URL ?? "",
        ports,
        process.env.VITEST_POOL_ID,
      );
  }

  onCollected(files: RunnerTestFile[]) {
    const shard = parseShard(process.env.DB_SHARD);
    if (!shard) return;
    for (const file of files)
      if (buildsSchemaPerTest(file.filepath)) {
        const name = relative(this.config.root, file.filepath);
        sliceTests(file, shard, name.replaceAll("\\", "/"));
      }
  }
}
