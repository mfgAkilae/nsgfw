import { globSync, statSync } from "node:fs";

// CI runs the database tests in shards, DB_SHARD=1/7 to 7/7, one job with its
// own PostgreSQL each. Whole files go to exactly one shard. The files below
// take longer than a shard may, and each of their tests builds its own schema,
// so every shard runs them and keeps every n-th test.
export const slicedFiles = ["apps/server/test/versions.db.test.ts"];

export interface Shard {
  index: number;
  count: number;
}

export function parseShard(value: string | undefined): Shard | undefined {
  if (!value) return undefined;
  const match = /^(\d+)\/(\d+)$/.exec(value);
  const index = Number(match?.[1]),
    count = Number(match?.[2]);
  if (!match || index < 1 || index > count)
    throw new Error("DB_SHARD must name a shard like 2/6, got " + value);
  return { index: index - 1, count };
}

// Largest file first, each to the shard with the least so far. File size
// stands in for run time, so the plan needs no recorded timings.
export function shardFiles(sizes: Record<string, number>, shard: Shard) {
  const load = Array.from({ length: shard.count }, () => 0);
  const files: string[] = [];
  const largestFirst = Object.entries(sizes).sort(
    ([a, sizeA], [b, sizeB]) => sizeB - sizeA || (a < b ? -1 : 1),
  );
  for (const [file, size] of largestFirst) {
    const lightest = load.indexOf(Math.min(...load));
    load[lightest] = (load[lightest] ?? 0) + size;
    if (lightest === shard.index) files.push(file);
  }
  return files;
}

export function dbTestFiles(shard: Shard, root = import.meta.dirname) {
  const sizes: Record<string, number> = {};
  for (const found of globSync("{apps,packages}/**/*.db.test.ts", {
    cwd: root,
    exclude: ["**/node_modules/**"],
  })) {
    const file = found.replaceAll("\\", "/");
    if (!slicedFiles.includes(file))
      sizes[file] = statSync(root + "/" + file).size;
  }
  return [...slicedFiles, ...shardFiles(sizes, shard)];
}

interface Task {
  type: string;
  mode: string;
  tasks?: Task[];
}

// Tests are counted in collection order, which is the same in every shard.
export function sliceTests(suite: Task, shard: Shard, seen = { tests: 0 }) {
  const runs = (task: Task) => task.mode === "run" || task.mode === "queued";
  for (const task of suite.tasks ?? []) {
    if (task.type === "suite") sliceTests(task, shard, seen);
    else if (seen.tests++ % shard.count !== shard.index && runs(task))
      task.mode = "skip";
  }
  // A suite without a test left must not run its hooks either.
  if (runs(suite) && suite.tasks?.length && !suite.tasks.some(runs))
    suite.mode = "skip";
}
