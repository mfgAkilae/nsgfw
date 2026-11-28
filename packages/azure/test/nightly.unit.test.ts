import { describe, expect, it } from "vitest";
import type { NetworkSecurityGroup } from "@azure/arm-network";
import { nightlyContext } from "./nightly-context.js";
import { exerciseNsg } from "./isolated-nsg.js";

const id = "00000000-0000-4000-8000-000000000001",
  group = "/subscriptions/" + id + "/resourceGroups/nsgfw-nightly-tests";
const env = {
  GITHUB_ACTIONS: "true",
  GITHUB_REPOSITORY: "mfgAkilae/nsgfw",
  GITHUB_REF: "refs/heads/main",
  GITHUB_EVENT_NAME: "schedule",
  AZURE_TENANT_ID: id,
  NSGFW_TEST_SUBSCRIPTION_ID: id,
};
describe("nightly access", () => {
  it("allows schedule and manual runs on main only", () => {
    for (const event of ["schedule", "workflow_dispatch"])
      expect(nightlyContext({ ...env, GITHUB_EVENT_NAME: event })).toEqual({
        tenant: id,
        subscription: id,
      });
    for (const other of [
      { GITHUB_REPOSITORY: "fork/nsgfw" },
      { GITHUB_EVENT_NAME: "pull_request" },
      { GITHUB_EVENT_NAME: "pull_request_target" },
      { GITHUB_REF: "refs/heads/other" },
      { GITHUB_ACTIONS: "false" },
      { AZURE_TENANT_ID: "" },
    ])
      expect(() => nightlyContext({ ...env, ...other })).toThrow();
  });
  function fixture(
    options: {
      partial?: boolean;
      foreign?: boolean;
      collision?: boolean;
      stillExists?: boolean;
    } = {},
  ) {
    const calls: string[] = [];
    let state: NetworkSecurityGroup | undefined = options.collision
      ? { name: "existing" }
      : undefined;
    const ops = {
      read() {
        calls.push("read");
        return Promise.resolve(state);
      },
      create(name: string, value: NetworkSecurityGroup) {
        calls.push("create");
        state = {
          ...value,
          id:
            group +
            "/providers/Microsoft.Network/networkSecurityGroups/" +
            name,
          provisioningState: "Succeeded",
          ...(options.foreign ? { tags: { owner: "other" } } : {}),
        };
        return options.partial
          ? Promise.reject(new Error("create interrupted"))
          : Promise.resolve();
      },
      remove() {
        calls.push("remove");
        if (!options.stillExists) state = undefined;
        return Promise.resolve();
      },
    };
    return { calls, run: () => exerciseNsg(ops, group, "fixture-region") };
  }
  it("reads back both creation and removal", async () => {
    const f = fixture();
    await f.run();
    expect(f.calls).toEqual([
      "read",
      "create",
      "read",
      "read",
      "remove",
      "read",
    ]);
  });
  it("cleans an owned resource after an interrupted create", async () => {
    const f = fixture({ partial: true });
    await expect(f.run()).rejects.toThrow("create interrupted");
    expect(f.calls).toEqual(["read", "create", "read", "remove", "read"]);
  });
  it("leaves existing and foreign resources unchanged and reports failed deletion", async () => {
    const f = fixture({ collision: true });
    await expect(f.run()).rejects.toThrow("exists");
    expect(f.calls).toEqual(["read"]);
    const g = fixture({ foreign: true });
    await expect(g.run()).rejects.toThrow("ownership");
    expect(g.calls).not.toContain("remove");
    const h = fixture({ stillExists: true });
    await expect(h.run()).rejects.toThrow("still exists");
  });
});
