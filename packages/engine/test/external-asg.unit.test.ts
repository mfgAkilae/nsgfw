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
    asgUnsupported: z === service,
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

it("counts only local member IPs on the own side and keeps all member IPs on the far side", () => {
  const one = zone("one", "10.1.1.0/24");
  const two = zone("two", "10.1.2.0/24");
  const far = zone("far", "10.1.3.0/24", "remote-spoke");
  for (const z of [one, two]) z.settings.egressPosture = "strict";
  const targets = [one, two, far];
  const asg = present(inventory.externalAsgs[0]);
  const result = createTranslationSnapshot(
    {
      ...base,
      zones: targets,
      rules: [rule("fallback", "aks", far.id)],
    },
    {
      ...inventory,
      subnets: targets.map((z) => ({
        id: z.subnetId,
        vnetId: z.vnetId,
        prefixes: z.prefixes,
        asgUnsupported: true,
      })),
      externalAsgs: [
        {
          ...asg,
          members: [
            {
              id: "node-one",
              addresses: [{ subnetId: one.subnetId, address: "10.1.1.5" }],
            },
            {
              id: "node-two",
              addresses: [{ subnetId: two.subnetId, address: "10.1.2.5" }],
            },
          ],
        },
      ],
    },
  );
  const sources = (id: string, direction: "inbound" | "outbound") => {
    const policy = present(result.nsgs.find((nsg) => nsg.zoneId === id));
    return policy[direction]
      .filter((entry) => entry.origin.kind === "rule")
      .flatMap((entry) => entry.source);
  };
  expect(sources(one.id, "outbound")).toEqual(["10.1.1.5"]);
  expect(sources(two.id, "outbound")).toEqual(["10.1.2.5"]);
  expect(sources(far.id, "inbound")).toEqual(["10.1.1.5", "10.1.2.5"]);
});

it("uses the verified VNet in an ASG pin before the member subnet enters the Version", () => {
  const asg = present(inventory.externalAsgs[0]);
  const result = createTranslationSnapshot(
    {
      ...base,
      zones: [local],
      rules: [rule("new-selector", "aks", local.id)],
    },
    {
      ...inventory,
      subnets: inventory.subnets.filter((s) => s.id === local.subnetId),
      externalAsgs: [
        {
          ...asg,
          members: asg.members.map((member) => ({
            ...member,
            addresses: member.addresses.map((config) => ({
              ...config,
              vnetId: memberZone.vnetId,
            })),
          })),
        },
      ],
    },
  );
  expect(
    armSecurityRules(present(result.nsgs[0])).some((r) =>
      Object.hasOwn(r.properties, "sourceApplicationSecurityGroups"),
    ),
  ).toBe(true);
});

it("splits mixed VMSS and private endpoint selectors on both sides of an ASG Rule", () => {
  const asg = present(inventory.externalAsgs[0]);
  const mixed = {
    ...inventory,
    externalAsgs: [
      {
        ...asg,
        members: [
          ...asg.members,
          {
            id:
              resource.replace("microsoft.network/", "microsoft.compute/") +
              "virtualmachinescalesets/workers/virtualmachines/0/networkinterfaces/node",
            addresses: [{ subnetId: memberZone.subnetId, address: "10.1.1.6" }],
          },
          {
            id: resource + "privateendpoints/mixed",
            privateEndpoint: true as const,
            addresses: [{ subnetId: endpoint.subnetId, address: "10.1.4.8" }],
          },
        ],
      },
    ],
  };
  const result = createTranslationSnapshot(
    {
      ...base,
      zones: zones.map((z) => ({
        ...z,
        settings: { ...z.settings, egressPosture: "strict" as const },
      })),
      rules: [rule("out", "aks", local.id), rule("in", local.id, "aks")],
    },
    mixed,
  );
  const rows = (target: string, direction: string) =>
    armSecurityRules(present(result.nsgs.find((n) => n.zoneId === target)))
      .filter(
        (r) =>
          r.name.startsWith("nsgfw-r") &&
          r.properties.direction.toLowerCase() === direction,
      )
      .map((r) => r.properties);
  for (const [direction, side] of [
    ["inbound", "source"],
    ["outbound", "destination"],
  ] as const) {
    const far = rows(local.id, direction);
    const refs = side + "ApplicationSecurityGroups";
    expect(far).toContainEqual(
      expect.objectContaining({ [refs]: [{ id: asgId }] }),
    );
    const fallback = far.find((row) =>
      JSON.stringify(row).includes("10.1.4.8"),
    );
    expect(fallback, JSON.stringify({ direction, far })).toBeDefined();
    expect(fallback).not.toHaveProperty(refs);
    expect(
      far
        .filter((row) => Object.hasOwn(row, refs))
        .every(
          (row) =>
            !Object.hasOwn(row, side + "AddressPrefix") &&
            !Object.hasOwn(row, side + "AddressPrefixes"),
        ),
    ).toBe(true);
    expect(JSON.stringify(far)).not.toContain("10.1.1.5");
    expect(JSON.stringify(far)).not.toContain("10.1.1.6");
  }
  for (const [direction, side] of [
    ["outbound", "source"],
    ["inbound", "destination"],
  ] as const) {
    const own = rows(memberZone.id, direction);
    expect(own).toContainEqual(
      expect.objectContaining({
        [side + "ApplicationSecurityGroups"]: [{ id: asgId }],
      }),
    );
    expect(JSON.stringify(own)).not.toContain("10.1.4.8");
    const privateSide = rows(endpoint.id, direction);
    expect(JSON.stringify(privateSide)).toContain("10.1.4.8");
    expect(
      privateSide.every(
        (row) => !Object.hasOwn(row, side + "ApplicationSecurityGroups"),
      ),
    ).toBe(true);
  }
});
