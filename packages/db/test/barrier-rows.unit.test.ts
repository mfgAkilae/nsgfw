import { expect, it } from "vitest";
import { barrierRows } from "../src/deployment-plan.js";

// Issue 230: the NSG writes after one barrier can belong to several
// Environments. Each gets a row of its own, as a barrier stands in one.

const barrier = {
  id: "barrier:" + "a".repeat(32),
  after: ["nsg:one", "nsg:two", "subnet:three"],
};

it("names the row of a barrier before NSG and subnet writes by its Environment too when they belong to one", () => {
  // The name of the barrier leaves the Environment out, and a row of one
  // Version and name can belong to one Environment only.
  const [one] = barrierRows(barrier, () => "env1");
  const [two] = barrierRows(barrier, () => "env2");
  expect(one).toEqual({
    id: expect.stringMatching(/^barrier:[0-9a-f]{32}$/) as string,
    owner: "env1",
    after: barrier.after,
  });
  expect(new Set([one?.id, two?.id, barrier.id]).size).toBe(3);
  const owners: Record<string, string> = {
    "nsg:one": "env1",
    "nsg:two": "env2",
  };
  expect(
    barrierRows(barrier, (id) => owners[id] ?? "env1").find(
      (row) => row.owner === "env1",
    )?.id,
  ).toBe(one?.id);
});

it("keeps the name of a barrier before network interface writes", () => {
  const joins = { ...barrier, after: ["nic2:one", "nic2:two"] };
  expect(barrierRows(joins, () => "env1")).toEqual([
    { id: barrier.id, owner: "env1", after: joins.after },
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
