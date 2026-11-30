import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        test: { name: "unit", include: ["{apps,packages}/**/*.unit.test.ts"] },
      },
      {
        test: {
          name: "db",
          include: ["{apps,packages}/**/*.db.test.ts"],
          fileParallelism: false,
        },
      },
      {
        test: { name: "azure", include: ["packages/azure/**/*.azure.test.ts"] },
      },
      {
        test: {
          name: "perf",
          include: ["packages/**/*.perf.test.ts"],
          testTimeout: 0,
        },
      },
    ],
  },
});
