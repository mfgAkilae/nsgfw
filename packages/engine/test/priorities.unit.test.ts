import { expect, it } from "vitest";
import type { PackedRule } from "../src/types.js";
import { rankRules } from "../src/priorities.js";

function row(id: string, split = "a"): PackedRule {
  return {
    origin: { kind: "rule", ruleId: id },
    name: id + "-" + split,
    description: id,
    source: ["*"],
    destination: ["*"],
    access: "allow",
    protocol: "Tcp",
    sourcePorts: "*",
    destinationPorts: "*",
    sourcePartition: ["any"],
    destinationPartition: ["any"],
  };
}
const rows = (...ids: string[]) => ids.map((id) => row(id));
const values = (items: { priority: number }[]) => items.map((r) => r.priority);

it("retains example 8 priorities across insert, move and disable against each committed Version", () => {
  const start = rankRules(rows("1", "2", "3", "4"), []);
  expect(values(start)).toEqual([911, 1703, 2496, 3288]);
  const insert = rankRules(rows("1", "5", "2", "3", "4"), start);
  expect(values(insert)).toEqual([911, 1307, 1703, 2496, 3288]);
  const move = rankRules(rows("4", "1", "5", "2", "3"), insert);
  expect(values(move)).toEqual([515, 911, 1307, 1703, 2496]);
  const disable = rankRules(rows("4", "1", "5", "3"), move);
  expect(values(disable)).toEqual([515, 911, 1307, 2496]);
  expect(rankRules(rows("4", "1", "5", "3"), disable)).toEqual(disable);
});

it("rebalances exactly the first half-full window from example 8", () => {
  const previous = [500, 1000, 1001, 1002, 1003, 3000].map((priority, i) => ({
    name: String(i + 1) + "-a",
    priority,
  }));
  const result = rankRules(rows("1", "2", "3", "7", "4", "5", "6"), previous);
  expect(values(result)).toEqual([500, 998, 1000, 1002, 1003, 1005, 3000]);
});

it("fills both sibling edges first, centres other Rule blocks, and retains the lowest-ending subsequence in a tie", () => {
  const packed = [
    row("1", "a"),
    row("1", "b"),
    row("2"),
    row("3", "a"),
    row("3", "b"),
  ];
  expect(
    values(
      rankRules(packed, [
        { name: "1-a", priority: 500 },
        { name: "3-b", priority: 1000 },
      ]),
    ),
  ).toEqual([500, 501, 750, 999, 1000]);
  const previous = rankRules(rows("1", "2"), []);
  expect(values(rankRules(rows("2", "1"), previous))).toEqual([779, 1439]);
  // An especially large block still fits a tight gap beside two singletons.
  const large = [
    row("0"),
    ...Array.from({ length: 10 }, (_, i) => row("1", String(i))),
    row("2"),
    row("3"),
    row("4"),
  ];
  expect(
    values(
      rankRules(large, [
        { name: "0-a", priority: 1000 },
        { name: "4-a", priority: 1013 },
      ]),
    ),
  ).toEqual(Array.from({ length: 14 }, (_, i) => 1000 + i));
});

it("rebalances against either band edge without moving a remote anchor", () => {
  expect(
    values(
      rankRules(rows("a", "b", "c"), [
        { name: "b-a", priority: 120 },
        { name: "c-a", priority: 3000 },
      ]),
    ),
  ).toEqual([121, 123, 3000]);
  expect(
    values(
      rankRules(rows("a", "b", "c"), [
        { name: "a-a", priority: 1000 },
        { name: "b-a", priority: 4079 },
      ]),
    ),
  ).toEqual([1000, 4076, 4078]);
});

it("terminates and respects every integer priority when the whole band exceeds half occupancy", () => {
  const all = Array.from({ length: 1988 }, (_, i) => row(String(i)));
  const stored = all
    .slice(1)
    .map((r, i) => ({ name: r.name, priority: 120 + i }));
  const result = rankRules(all, stored);
  expect(result.map((r) => r.priority)).toEqual(
    all.map((_, i) => Math.round(119 + ((i + 1) * 3961) / (all.length + 1))),
  );
  expect(rankRules(all, result)).toEqual(result);
});

it("keeps order and uniqueness for every subset and permutation of four stored rules with dense and sparse priorities", () => {
  function orders(ids: string[]): string[][] {
    return [
      [],
      ...ids.flatMap((id) =>
        orders(ids.filter((other) => id !== other)).map((tail) => [
          id,
          ...tail,
        ]),
      ),
    ];
  }
  for (const stored of [
    [120, 121, 122, 4079],
    [500, 1000, 2000, 3000],
  ]) {
    const previous = stored.map((priority, i) => ({
      name: String(i) + "-a",
      priority,
    }));
    for (const order of orders(["0", "1", "2", "3"])) {
      for (let pos = 0; pos <= order.length; pos++) {
        const packed = rows(...order.toSpliced(pos, 0, "new", "another"));
        const result = rankRules(packed, previous);
        const priorities = values(result);
        expect(
          priorities.every(
            (v, i) =>
              v >= 120 &&
              v <= 4079 &&
              Number.isInteger(v) &&
              v > (priorities[i - 1] ?? 119),
          ),
        ).toBe(true);
        expect(rankRules(packed, result)).toEqual(result);
      }
    }
  }
});

it("keeps sibling blocks consecutive when two prior siblings exhaust their gap", () => {
  const packed = [
    row("before"),
    row("1", "a"),
    row("1", "b"),
    row("1", "c"),
    row("after"),
  ];
  const previous = [
    { name: "before-a", priority: 500 },
    { name: "1-a", priority: 1000 },
    { name: "1-c", priority: 1001 },
    { name: "after-a", priority: 3000 },
  ];
  const result = values(rankRules(packed, previous));
  expect(result).toEqual([500, 1000, 1001, 1002, 3000]);
});
