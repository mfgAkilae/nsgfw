import { expect, it } from "vitest";
import type { PrecheckResource } from "@nsgfw/db";
import { deploymentPrecheck } from "../src/deployment-precheck.js";

const context = {
  stage: "commit",
  setId: "set",
  revision: 1,
  baseVersion: 1,
} as const;
const nic = (index: number) =>
  "/subscriptions/s/resourcegroups/rg/providers/microsoft.network/networkinterfaces/nic-" +
  String(index);

it("reads at most eight resources at once and reports the first drift in write order", async () => {
  let active = 0,
    peak = 0;
  const drifted = new Set([nic(15), nic(33)]);
  const check = deploymentPrecheck({
    get: async (id) => {
      active++;
      peak = Math.max(peak, active);
      // Later resources answer first.
      await new Promise((r) => setTimeout(r, 40 - Number(id.slice(-2))));
      active--;
      return drifted.has(id) ? { location: "eastus" } : null;
    },
    nsgUsage: () => Promise.resolve({ currentValue: 0, limit: 10 }),
  });
  const resources: PrecheckResource[] = Array.from({ length: 24 }, (_, i) => ({
    kind: "createAsg",
    resourceId: nic(10 + i),
    environmentId: "env",
    region: "eastus",
    previous: null,
    target: { kind: "asg", location: "eastus", tags: {} },
  }));
  expect(await check(resources, context)).toBe("Drift: " + nic(15));
  expect(peak).toBe(8);
});
