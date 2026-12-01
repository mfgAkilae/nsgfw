import { expect, it } from "vitest";
import { barrierRows } from "../src/deployment-plan.js";

// Issue 230: the NSG writes after one barrier can belong to several
// Environments. Each gets a row of its own, as a barrier stands in one.

const barrier = {
  id: "barrier:" + "a".repeat(32),
  after: ["nsg:one", "nsg:two", "subnet:three"],
};

it("keeps the name of a barrier whose writes after it belong to one Environment", () => {
  expect(barrierRows(barrier, () => "env1")).toEqual([
    { id: barrier.id, owner: "env1", after: barrier.after },
  ]);
});

it("gives every Environment of the writes after a barrier a row named by both", () => {
  const owners: Record<string, string> = {
    "nsg:one": "env1",
    "nsg:two": "env2",
    "subnet:three": "env1",
  };
  const rows = barrierRows(barrier, (id) => owners[id]);
  expect(rows.map(({ owner, after }) => [owner, after])).toEqual([
    ["env1", ["nsg:one", "subnet:three"]],
    ["env2", ["nsg:two"]],
  ]);
  const [a, b] = rows;
  expect(a?.id).toMatch(/^barrier:[0-9a-f]{32}$/);
  expect(b?.id).toMatch(/^barrier:[0-9a-f]{32}$/);
  expect(new Set([a?.id, b?.id, barrier.id]).size).toBe(3);
  expect(barrierRows(barrier, (id) => owners[id])).toEqual(rows);
});

it("refuses a barrier before a write without Environment", () => {
  expect(() => barrierRows(barrier, () => undefined)).toThrow(
    "Member-step barrier without Environment.",
  );
});
