import { expect, it } from "vitest";
import { planWrites } from "../src/index.js";
import { azureNics, memberMove } from "./member-scale.js";

// Issue 221: a guard for the size of a Preview. The equivalence test does not
// import this file, since the write plan before issue 221 needs 4 million
// edges for it.
it("keeps the plan of 2,000 moving network interfaces under 10 MB as JSON", () => {
  const { deployed, target, facts } = memberMove(2000, "realistic", azureNics);
  const plan = planWrites(deployed, target, facts);
  expect(plan.barriers).toHaveLength(1);
  expect(JSON.stringify(plan).length).toBeLessThan(10e6);
});

// Issue 230: 200 NSG writes in the VNet of 2,000 moving network interfaces
// held 800,000 edges before.
it("keeps the plan of 200 changed NSGs and 2,000 moving network interfaces in one VNet under 10 MB as JSON", () => {
  const { deployed, target, facts } = memberMove(
    2000,
    "realistic",
    azureNics,
    200,
  );
  const plan = planWrites(deployed, target, facts);
  expect(plan.writes.filter((w) => w.kind === "updateNsg")).toHaveLength(200);
  expect(plan.barriers).toHaveLength(3);
  expect(plan.edges).toEqual([]);
  expect(JSON.stringify(plan).length).toBeLessThan(10e6);
});
