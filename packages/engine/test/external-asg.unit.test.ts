import { expect, it } from "vitest";
import { ruleBaseSchema } from "@nsgfw/model";
import {
  armSecurityRules,
  createTranslationSnapshot,
  translateIncremental,
} from "../src/index.js";
import { compact, present, rule, zone } from "./preview-fixture.js";

const resource =
  "/subscriptions/00000000-0000-4000-8000-000000000001/resourcegroups/net/providers/microsoft.network/";
const asgId = resource + "applicationsecuritygroups/aks";
const memberZone = zone("nodes", "10.1.1.0/24");
const local = zone("same", "10.1.2.0/24");
const remote = zone("remote", "10.1.1.0/24", "other-spoke");
const service = zone("postgres", "10.1.3.0/24");
const endpoint = zone("endpoint", "10.1.4.0/24");
const zones = [memberZone, local, remote, service, endpoint];
const base = ruleBaseSchema.parse({
  zones,
  addresses: [
    { id: "aks", kind: "externalAsg", name: "AKS", asgId: asgId.toUpperCase() },
  ],
  rules: [
    rule("allow", "aks", local.id),
    rule("remote", "aks", remote.id),
    rule("service", "aks", service.id),
    rule("endpoint", "aks", endpoint.id),
  ],
  services: [],
  serviceGroups: [],
});
const inventory = {
  ...compact,
  externalAsgs: [
    {
      id: asgId,
      members: [
        {
          id: resource + "networkinterfaces/node",
          addresses: [
            { subnetId: memberZone.subnetId, address: "10.1.1.5" },
            { subnetId: memberZone.subnetId, address: "fd00::5" },
          ],
        },
      ],
      ipv6OnlyMemberIds: [],
    },
  ],
  subnets: zones.map((z) => ({
    id: z.subnetId,
    vnetId: z.vnetId,
    prefixes: [...z.prefixes, `fd00:${String(z.id.length)}::/64`],
    ...(z === service && { asgUnsupported: true as const }),
  })),
  privateEndpointSubnetIds: [endpoint.subnetId],
};

it("renders ASG references only for the owning VNet and uses named fallback partitions", () => {
  const result = createTranslationSnapshot(base, inventory);
  for (const [target, usesReference] of [
    [local, true],
    [remote, false],
    [service, false],
    [endpoint, false],
  ] as const) {
    const policy = present(result.nsgs.find((n) => n.zoneId === target.id));
    const arm = armSecurityRules(policy).filter((r) =>
      r.name.startsWith("nsgfw-r"),
    );
    expect(
      arm.some((r) =>
        Object.hasOwn(r.properties, "sourceApplicationSecurityGroups"),
      ),
    ).toBe(usesReference);
    expect(
      arm.some((r) => JSON.stringify(r.properties).includes("10.1.1.5")),
    ).toBe(!usesReference);
  }
  const localPolicy = present(result.nsgs.find((n) => n.zoneId === local.id));
  expect(
    localPolicy.inbound.filter((r) => r.origin.kind === "rule"),
  ).toHaveLength(2);
  expect(
    result.nsgs
      .find((n) => n.zoneId === remote.id)
      ?.outbound.some((r) => r.origin.kind === "rule"),
  ).toBe(false);
});

it("recompiles impacted NSGs after a pinned membership-only edit", () => {
  const before = createTranslationSnapshot(base, inventory);
  const next = structuredClone(inventory);
  present(
    present(present(next.externalAsgs[0]).members[0]).addresses[0],
  ).address = "10.1.1.9";
  const after = translateIncremental(before, base, next);
  expect(after.preview.nsgs.map((n) => n.managedNsgId)).toContain(
    remote.managedNsgId,
  );
  expect(after.preview.nsgs.map((n) => n.managedNsgId)).not.toContain(
    local.managedNsgId,
  );
});

it("rejects a Change set that references more than 100 ASGs on one NSG", () => {
  const source = present(inventory.externalAsgs[0]);
  const externalAsgs = Array.from({ length: 101 }, (_, index) => ({
    ...source,
    id: `${asgId}-${String(index)}`,
  }));
  const addresses = externalAsgs.map(({ id }, index) => ({
    kind: "externalAsg" as const,
    id: `asg-${String(index)}`,
    name: id,
    asgId: id,
  }));
  const ruleBase = {
    ...base,
    addresses,
    rules: [
      { ...rule("large", "aks", local.id), source: addresses.map((a) => a.id) },
    ],
  };
  expect(() =>
    createTranslationSnapshot(ruleBase, { ...inventory, externalAsgs }),
  ).toThrow(/asgsPerNsg/);
});

it("uses IP fallback when a member is a private endpoint", () => {
  const asg = present(inventory.externalAsgs[0]);
  const withEndpoint = {
    ...inventory,
    externalAsgs: [
      {
        ...asg,
        members: asg.members.map((member) => ({
          ...member,
          privateEndpoint: true as const,
        })),
      },
    ],
  };
  const result = createTranslationSnapshot(base, withEndpoint);
  const policy = present(result.nsgs.find((n) => n.zoneId === local.id));
  const arm = armSecurityRules(policy).filter((r) =>
    r.name.startsWith("nsgfw-r"),
  );
  expect(
    arm.some((r) =>
      Object.hasOwn(r.properties, "sourceApplicationSecurityGroups"),
    ),
  ).toBe(false);
  expect(
    arm.some((r) => JSON.stringify(r.properties).includes("10.1.1.5")),
  ).toBe(true);
});

it("does not treat legacy Import prefixes as a verified ASG reference", () => {
  const result = createTranslationSnapshot(base, {
    ...inventory,
    externalAsgs: [{ id: asgId, addresses: ["10.1.1.5"] }],
  });
  const policy = present(result.nsgs.find((n) => n.zoneId === local.id));
  expect(policy.inbound.every((r) => r.origin.kind === "system")).toBe(true);
});
