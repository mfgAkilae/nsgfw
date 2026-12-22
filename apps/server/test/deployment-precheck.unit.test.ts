import { expect, it, vi } from "vitest";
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

it("lets only the drifted resources of a closing tool Commit fail and leaves policies to Azure", async () => {
  const policy = vi.fn(() => Promise.resolve("denied"));
  const usage = { currentValue: 0, limit: 10 };
  const reader = {
    get: (id: string) =>
      Promise.resolve(
        id === nic(2) ? { location: "eastus", properties: {} } : null,
      ),
    nsgUsage: () => Promise.resolve(usage),
  };
  const drifted = new Map<string, string>();
  const check = deploymentPrecheck(reader, policy, drifted);
  const resources: PrecheckResource[] = [1, 2, 3, 4].map((index) => ({
    kind: "createAsg",
    resourceId: nic(index),
    environmentId: "env",
    region: "eastus",
    previous: null,
    target: { kind: "asg", location: "eastus", tags: {} },
    // Resource 3 imports from the drifted resource 2.
    ...(index === 3 && {
      related: {
        resourceId: nic(2),
        previous: { kind: "subnet", nsgId: "nsg" },
      },
    }),
  }));
  const deployment = {
    stage: "deployment",
    version: 1,
    environmentId: "env",
  } as const;
  const closing = resources.map((r) => ({ ...r, closesOnly: true as const }));
  expect(await check(closing, deployment)).toBeNull();
  expect([...drifted]).toEqual([
    [nic(2), "Drift: " + nic(2)],
    [nic(3), "Drift: " + nic(2)],
  ]);
  expect(policy).not.toHaveBeenCalled();
  usage.currentValue = 11;
  expect(await check(closing, deployment)).toBe(
    "NSG limit exceeded in s/eastus",
  );
  usage.currentValue = 0;
  // Writes that can open traffic stop with the first finding.
  drifted.clear();
  const [first, second, third] = closing;
  const mixed = [resources[0], second, third].flatMap((r) => r ?? []);
  expect(await check(mixed, deployment)).toBeNull();
  expect([...drifted]).toEqual([
    [nic(2), "Drift: " + nic(2)],
    [nic(3), "Drift: " + nic(2)],
    [nic(1), "Drift on another resource of this Deployment."],
  ]);
  expect(policy).toHaveBeenLastCalledWith([resources[0]], deployment);
  drifted.clear();
  const undrifted = [first, resources[3]].flatMap((r) => r ?? []);
  expect(await check(undrifted, deployment)).toBeNull();
  expect([...drifted]).toEqual([[nic(4), "denied"]]);
  policy.mockClear();
  // A person's Commit stops as a whole.
  drifted.clear();
  expect(await check(resources, deployment)).toBe("Drift: " + nic(2));
  expect(drifted.size).toBe(0);
  expect(policy).toHaveBeenCalledOnce();
});
