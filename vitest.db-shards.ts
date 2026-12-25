import { globSync, readFileSync, statSync } from "node:fs";

// CI runs the database tests in shards, with a PostgreSQL cluster per
// worker. A test that uses the publication fixture builds its own
// schema, so every shard runs the files that import the fixture and keeps
// every n-th test. Any other file goes to exactly one shard as a whole.

export interface Shard {
  index: number;
  count: number;
}

// Vitest reuses pool IDs (1..maxWorkers) only after a file finishes. Using
// separate ports keeps role changes, locks and pg_stat_activity isolated.
export function workerPorts(value: string | undefined) {
  if (value === undefined) return [];
  const ports = value.split(",").map(Number);
  if (
    ports.some((port) => !Number.isInteger(port) || port < 1 || port > 65535) ||
    new Set(ports).size !== ports.length
  )
    throw new Error("DB_WORKER_PORTS must list distinct PostgreSQL ports");
  return ports;
}

export function workerDatabase(
  url: string,
  ports: number[],
  poolId: string | undefined,
) {
  const port = ports[Number(poolId) - 1];
  if (!port)
    throw new Error(
      "No PostgreSQL port for VITEST_POOL_ID " + (poolId ?? "unset"),
    );
  const database = new URL(url);
  database.port = String(port);
  return database.href;
}

export function parseShard(value: string | undefined): Shard | undefined {
  if (!value) return undefined;
  const match = /^(\d+)\/(\d+)$/.exec(value);
  const index = Number(match?.[1]),
    count = Number(match?.[2]);
  if (!match || index < 1 || index > count)
    throw new Error("DB_SHARD must name a shard like 2/7, got " + value);
  return { index: index - 1, count };
}

export function buildsSchemaPerTest(path: string) {
  return readFileSync(path, "utf8").includes('publication-fixture.js"');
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
  const shared: string[] = [];
  const sizes: Record<string, number> = {};
  for (const found of globSync("{apps,packages}/**/*.db.test.ts", {
    cwd: root,
    exclude: ["**/node_modules/**"],
  })) {
    const file = found.replaceAll("\\", "/");
    if (buildsSchemaPerTest(root + "/" + file)) shared.push(file);
    else sizes[file] = statSync(root + "/" + file).size;
  }
  return [...shared.sort(), ...shardFiles(sizes, shard)];
}

interface Task {
  type: string;
  mode: string;
  tasks?: Task[];
}

// Tests are counted in collection order, which is the same in every shard.
// The count starts at a number derived from the file name. Otherwise the
// first shards would get the first test of every short file.
export function sliceTests(
  suite: Task,
  shard: Shard,
  file: string,
  seen = { tests: Buffer.from(file).reduce((sum, byte) => sum + byte, 0) },
) {
  const runs = (task: Task) => task.mode === "run" || task.mode === "queued";
  for (const task of suite.tasks ?? []) {
    if (task.type === "suite") sliceTests(task, shard, file, seen);
    else if (seen.tests++ % shard.count !== shard.index && runs(task))
      task.mode = "skip";
  }
  // A suite without a test left must not run its hooks either.
  if (runs(suite) && suite.tasks?.length && !suite.tasks.some(runs))
    suite.mode = "skip";
}
