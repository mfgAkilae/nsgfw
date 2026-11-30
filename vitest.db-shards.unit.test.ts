import { existsSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
  dbTestFiles,
  parseShard,
  shardFiles,
  sliceTests,
  slicedFiles,
} from "./vitest.db-shards.ts";

const shards = (count: number) =>
  Array.from({ length: count }, (_, index) => ({ index, count }));

it("reads a shard and rejects one outside its count", () => {
  expect(parseShard(undefined)).toBeUndefined();
  expect(parseShard("2/6")).toEqual({ index: 1, count: 6 });
  for (const value of ["0/6", "7/6", "2", "2/six"])
    expect(() => parseShard(value)).toThrow("DB_SHARD");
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

it("runs every database test file of the repository in one shard", () => {
  const plan = shards(7).map((shard) => dbTestFiles(shard));
  const whole = plan.flat().filter((file) => !slicedFiles.includes(file));
  expect(new Set(whole).size).toBe(whole.length);
  expect([...whole, ...slicedFiles].sort()).toEqual(
    dbTestFiles({ index: 0, count: 1 }).sort(),
  );
  for (const files of plan)
    expect(files).toEqual(expect.arrayContaining(slicedFiles));
  for (const file of slicedFiles) expect(existsSync(file)).toBe(true);
});

it("runs every test of a sliced file in one shard and leaves skipped tests alone", () => {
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
  const modes = shards(3).map((shard) => {
    const file = collect();
    sliceTests(file, shard);
    const [first, skipped, nested, fourth, fifth] = file.tasks;
    return [first, skipped, nested, ...(nested?.tasks ?? []), fourth, fifth]
      .map((task) => task?.mode)
      .join(" ");
  });
  expect(modes).toEqual([
    // Skipped and todo tests count too. A suite left without a test is skipped with its hooks.
    "run skip skip skip todo skip skip",
    "skip skip skip skip todo run skip",
    "skip skip run run todo skip run",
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
  expect(divided.map(({ count }) => count)).toEqual([7, 2]);
  for (const { count, started } of divided)
    expect(started?.split(", ").map(Number)).toEqual(
      Array.from({ length: count }, (_, index) => index + 1),
    );
});
