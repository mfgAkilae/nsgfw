import type { RunnerTestFile } from "vitest";
import { VitestTestRunner } from "vitest/runners";
import { parseShard, sliceTests, slicedFiles } from "./vitest.db-shards.ts";

export default class DbShardRunner extends VitestTestRunner {
  onCollected(files: RunnerTestFile[]) {
    const shard = parseShard(process.env.DB_SHARD);
    if (!shard) return;
    for (const file of files) {
      const path = file.filepath.replaceAll("\\", "/");
      if (slicedFiles.some((sliced) => path.endsWith("/" + sliced)))
        sliceTests(file, shard);
    }
  }
}
