import { expect, it } from "vitest";
import type { ResourceWrite } from "@nsgfw/engine";
import { memberPrecheckWrites } from "../src/deployment-members.js";

const nic = "/subscriptions/s/networkinterfaces/nic-1";
const asg = (name: string) =>
  "/subscriptions/s/applicationsecuritygroups/" + name;
const value = (asgs: string[]) => ({
  nicId: nic,
  environmentId: "env",
  vnetId: "vnet",
  ips: ["10.0.0.4"],
  asgs,
});
const group = (name: string) => ({
  id: asg(name),
  environmentId: "env",
  vnetId: "vnet",
  location: "eastus",
});
// vm leaves a and b in the first member step and joins c in the second.
const writes: ResourceWrite[] = [
  {
    id: "asg:" + asg("c"),
    kind: "createAsg",
    resourceId: asg("c"),
    asg: group("c"),
  },
  {
    id: "nic1:" + nic,
    kind: "updateNic",
    resourceId: nic,
    step: 1,
    member: { join: [], leave: [asg("a"), asg("b")], value: value([]) },
  },
  {
    id: "nic2:" + nic,
    kind: "updateNic",
    resourceId: nic,
    step: 2,
    member: { join: [asg("c")], leave: [], value: value([asg("c")]) },
  },
  {
    id: "asg:" + asg("b"),
    kind: "deleteAsg",
    resourceId: asg("b"),
    asg: group("b"),
  },
  { id: "nsg:nsg-1", kind: "updateNsg", resourceId: "nsg-1" },
];

it("checks a second member write as the final membership against the Deployed one", () => {
  const checked = memberPrecheckWrites(writes, "instance", 7, {
    deployed: [{ ...value([asg("a"), asg("b")]), region: "eastus" }],
    target: [{ ...value([asg("c")]), region: "eastus" }],
  });
  expect([...checked.keys()]).toEqual([
    "asg:" + asg("c"),
    "nic1:" + nic,
    "nic2:" + nic,
    "asg:" + asg("b"),
  ]);
  expect(checked.get("nic1:" + nic)).toEqual({
    environmentId: "env",
    region: "eastus",
    previous: {
      kind: "nic",
      asgs: [asg("a"), asg("b")],
      managed: [asg("a"), asg("b")],
    },
    target: { kind: "nic", asgs: [], managed: [asg("a"), asg("b")] },
  });
  // Azure receives the second write after the first one. Checked from the
  // Deployed membership, it covers both managed sets.
  const all = [asg("a"), asg("b"), asg("c")];
  expect(checked.get("nic2:" + nic)).toEqual({
    environmentId: "env",
    region: "eastus",
    previous: { kind: "nic", asgs: [asg("a"), asg("b")], managed: all },
    target: { kind: "nic", asgs: [asg("c")], managed: all },
  });
  expect(checked.get("asg:" + asg("c"))).toEqual({
    environmentId: "env",
    region: "eastus",
    previous: null,
    target: {
      kind: "asg",
      location: "eastus",
      tags: { "nsgfw-managed-by": "instance", "nsgfw-version": "7" },
    },
  });
  // checkPolicyRestrictions has no DELETE operation: the Preview reports it
  // as an unverified deletion.
  expect(checked.get("asg:" + asg("b"))).toMatchObject({
    target: null,
    previous: { kind: "asg", tags: { "nsgfw-managed-by": "instance" } },
  });
});

it("checks a lone second member write against its own baseline", () => {
  const [lone] = memberPrecheckWrites(
    writes.filter((w) => w.id === "nic2:" + nic),
    "instance",
    7,
    { deployed: [], target: [] },
  ).values();
  expect(lone).toMatchObject({
    previous: { kind: "nic", asgs: [], managed: [asg("c")] },
    target: { kind: "nic", asgs: [asg("c")], managed: [asg("c")] },
  });
});

it("checks an ASG adopted in place against its adopted state and a member write against every Managed ASG of its VNet", () => {
  const adopted = {
    kind: "asg" as const,
    location: "eastus",
    tags: { "nsgfw-managed-by": null },
  };
  const checked = memberPrecheckWrites(writes, "instance", 7, {
    deployed: [{ ...value([asg("a"), asg("b")]), region: "eastus" }],
    target: [{ ...value([asg("c")]), region: "eastus" }],
    asgs: ["a", "b", "c", "d"].map(group),
    adopted: new Map([[asg("c"), adopted]]),
  });
  expect(checked.get("asg:" + asg("c"))?.previous).toEqual(adopted);
  expect(checked.get("nic1:" + nic)?.target).toEqual({
    kind: "nic",
    asgs: [],
    managed: [asg("a"), asg("b"), asg("c"), asg("d")],
  });
});
