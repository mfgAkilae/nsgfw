import { defineConfig } from "vitest/config";
import { dbTestFiles, parseShard } from "./vitest.db-shards.ts";

const shard = parseShard(process.env.DB_SHARD);

export default defineConfig({
  test: {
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
          fileParallelism: false,
          ...(shard ? { runner: "./vitest.db-shard-runner.ts" } : {}),
        },
      },
      {
        test: { name: "azure", include: ["packages/azure/**/*.azure.test.ts"] },
      },
    ],
  },
});
