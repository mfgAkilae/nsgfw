import { expect, it } from "vitest";
import type { ResourceWrite } from "@nsgfw/engine";
import { visibleMemberWrites } from "../src/preview-projection.js";

const vnet = (name: string) =>
  "/subscriptions/s/resourcegroups/rg/providers/microsoft.network/virtualnetworks/" +
  name;
const nic = "/subscriptions/s/networkinterfaces/nic-b";
const asg = "/subscriptions/s/applicationsecuritygroups/asg-b";
// The network interface in VNet B shares 10.0.0.0/24 with Zones in VNets A and C.
const writes: ResourceWrite[] = [
  {
    id: "asg:" + asg,
    kind: "createAsg",
    resourceId: asg,
    asg: {
      id: asg,
      environmentId: "env",
      vnetId: vnet("b"),
      location: "eastus",
    },
  },
  {
    id: "nic1:" + nic,
    kind: "updateNic",
    resourceId: nic,
    step: 1,
    member: {
      join: [asg],
      leave: [],
      value: {
        nicId: nic,
        environmentId: "env",
        vnetId: vnet("b"),
        ips: ["10.0.0.5"],
        asgs: [asg],
      },
    },
  },
];
const ids = (visible: Set<ResourceWrite>) => [...visible].map((w) => w.id);

it("does not show a network interface through a readable Zone of another VNet with the same prefix", () => {
  const visible = visibleMemberWrites(
    writes,
    { canReadZone: (zone) => zone.id === "web" },
    [{ vnetId: vnet("A"), prefixes: ["10.0.0.0/24"] }],
    [],
  );
  expect(ids(visible)).toEqual([]);
});

it("keeps a network interface of a readable VNet when a hidden Zone of another VNet has the same prefix", () => {
  const visible = visibleMemberWrites(
    writes,
    { canReadZone: (zone) => zone.vnetId === vnet("b") },
    [],
    [{ vnetId: vnet("c"), prefixes: ["10.0.0.0/24"] }],
  );
  expect(ids(visible)).toEqual(["nic1:" + nic, "asg:" + asg]);
});

it("hides a network interface whose IP lies in a hidden Zone of its own VNet", () => {
  const visible = visibleMemberWrites(
    writes,
    { canReadZone: (zone) => zone.vnetId === vnet("b") },
    [],
    [{ vnetId: vnet("B"), prefixes: ["10.0.0.0/25"] }],
  );
  expect(ids(visible)).toEqual(["asg:" + asg]);
});
