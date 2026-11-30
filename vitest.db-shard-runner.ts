import { relative } from "node:path";
import type { RunnerTestFile } from "vitest";
import { VitestTestRunner } from "vitest/runners";
import {
  buildsSchemaPerTest,
  parseShard,
  sliceTests,
} from "./vitest.db-shards.ts";

export default class DbShardRunner extends VitestTestRunner {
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
