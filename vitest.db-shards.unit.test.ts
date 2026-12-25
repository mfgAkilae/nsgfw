import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
  buildsSchemaPerTest,
  dbTestFiles,
  parseShard,
  shardFiles,
  sliceTests,
  workerDatabase,
  workerPorts,
} from "./vitest.db-shards.ts";

const shards = (count: number) =>
  Array.from({ length: count }, (_, index) => ({ index, count }));

it("reads a shard and rejects one outside its count", () => {
  expect(parseShard(undefined)).toBeUndefined();
  expect(parseShard("2/6")).toEqual({ index: 1, count: 6 });
  for (const value of ["0/6", "7/6", "2", "2/six"])
    expect(() => parseShard(value)).toThrow("DB_SHARD");
});

it("assigns each Vitest worker its own cluster before fixtures connect", () => {
  expect(workerPorts(undefined)).toEqual([]);
  const url = "postgresql://postgres@127.0.0.1:5432/nsgfw_test?sslmode=disable";
  const ports = workerPorts("5432,5433,5434");
  expect(["1", "2", "3"].map((id) => workerDatabase(url, ports, id))).toEqual([
    url,
    url.replace("5432", "5433"),
    url.replace("5432", "5434"),
  ]);
  for (const id of [undefined, "0", "4", "bad"])
    expect(() => workerDatabase(url, ports, id)).toThrow("VITEST_POOL_ID");
  for (const list of ["", "5432,", "5432,5432", "0", "65536", "bad"])
    expect(() => workerPorts(list)).toThrow("DB_WORKER_PORTS");
});

it("gives every whole file to one shard and keeps the shards level", () => {
  const sizes = { a: 90, b: 60, c: 50, d: 40, e: 30, f: 10 };
  const plan = shards(3).map((shard) => shardFiles(sizes, shard));
  expect(plan).toEqual([
    ["a", "f"],
    ["b", "e"],
    ["c", "d"],
  ]);
});

it("runs every database test file in one shard, or test by test in all of them", () => {
  const all = dbTestFiles({ index: 0, count: 1 });
  const shared = all.filter(buildsSchemaPerTest);
  expect(shared).toContain("apps/server/test/versions.db.test.ts");
  expect(shared).not.toContain("packages/db/test/schema.db.test.ts");
  const plan = shards(12).map((shard) => dbTestFiles(shard));
  for (const files of plan)
    expect(files).toEqual(expect.arrayContaining(shared));
  const whole = plan.flat().filter((file) => !shared.includes(file));
  expect(new Set(whole).size).toBe(whole.length);
  expect([...whole, ...shared].sort()).toEqual(all.sort());
});

it("runs every test of a shared file in one shard and leaves skipped tests alone", () => {
  const collect = () => ({
    type: "suite",
    mode: "run",
    tasks: [
      { type: "test", mode: "run" },
      { type: "test", mode: "skip" },
      {
        type: "suite",
        mode: "run",
        tasks: [
          { type: "test", mode: "run" },
          { type: "test", mode: "todo" },
        ],
      },
      { type: "test", mode: "run" },
      { type: "test", mode: "run" },
    ],
  });
  const modes = (name: string) =>
    shards(3).map((shard) => {
      const file = collect();
      sliceTests(file, shard, name);
      const [first, skipped, nested, fourth, fifth] = file.tasks;
      return [first, skipped, nested, ...(nested?.tasks ?? []), fourth, fifth]
        .map((task) => task?.mode)
        .join(" ");
    });
  // Skipped and todo tests count too. A suite left without a test is skipped with its hooks.
  expect(modes("")).toEqual([
    "run skip skip skip todo skip skip",
    "skip skip skip skip todo run skip",
    "skip skip run run todo skip run",
  ]);
  // Another file name starts the count elsewhere, so short files do not all load the first shard.
  expect(modes("a")).toEqual([
    "skip skip run run todo skip run",
    "run skip skip skip todo skip skip",
    "skip skip skip skip todo run skip",
  ]);
});

it("starts every shard that the CI workflow divides its tests into", () => {
  const jobs = readFileSync(".github/workflows/ci.yml", "utf8").split(
    /^ {2}(?=\S)/m,
  );
  const divided = jobs.flatMap((job) => {
    const count = /matrix\.shard \}\}\/(\d+)/.exec(job)?.[1];
    const started = /^ +shard: \[([\d, ]+)\]$/m.exec(job)?.[1];
    return count ? [{ count: Number(count), started }] : [];
  });
  expect(divided.map(({ count }) => count)).toEqual([12, 4]);
  for (const { count, started } of divided)
    expect(started?.split(", ").map(Number)).toEqual(
      Array.from({ length: count }, (_, index) => index + 1),
    );
});
