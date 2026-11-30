import { expect, it, vi } from "vitest";
import { ruleBaseSchema, type Workload } from "@nsgfw/model";
import {
  armSecurityRules,
  computeDraftPreview,
  createTranslationSnapshot,
  equalPolicyRules,
  translateIncremental,
  pinnedAsgMembers,
  versionWriteState,
} from "../src/index.js";
import { membershipLimitFindings } from "../src/managed-asg.js";
import { compact, present, rule, zone } from "./preview-fixture.js";

const west = zone("web", "10.1.0.0/24", "west");
const east = zone("api", "10.1.0.0/24", "east");
const pe = zone("endpoint", "10.2.0.0/24", "west");
for (const [i, z] of [west, east, pe].entries()) {
  z.settings.egressPosture = "strict";
  z.prefixes.push("fd00:" + String(i + 1) + "::/64");
}
const zones = [west, east, pe];
const inventory = {
  ...compact,
  privateEndpointSubnetIds: [pe.subnetId],
  subnets: zones.map((z) => ({
    id: z.subnetId,
    vnetId: z.vnetId,
    prefixes: z.prefixes,
    asgUnsupported: false,
  })),
};
const workloads: Workload[] = [
  {
    id: "nic-a",
    kind: "nic",
    environmentId: "env",
    name: "NIC A",
    vnetId: "west",
    managedAsgId: "asg-west",
    addresses: [
      { address: "10.1.0.5", subnetId: west.subnetId },
      { address: "fd00::5", subnetId: west.subnetId },
    ],
  },
  {
    id: "nic-b",
    kind: "nic",
    environmentId: "env",
    name: "NIC B",
    vnetId: "east",
    managedAsgId: "asg-east",
    addresses: [{ address: "10.1.0.6", subnetId: east.subnetId }],
  },
  {
    id: "pe",
    kind: "privateEndpoint",
    environmentId: "env",
    name: "PE",
    vnetId: "west",
    addresses: [{ address: "10.2.0.4", subnetId: pe.subnetId }],
  },
];
const asg = {
  id: "members",
  name: "Applications",
  kind: "managedAsg" as const,
  workloads,
};
const base = ruleBaseSchema.parse({
  zones,
  addresses: [asg],
  services: [],
  serviceGroups: [],
  rules: zones.flatMap((z) => [
    rule("in-" + z.id, asg.id, z.id),
    rule("out-" + z.id, z.id, asg.id),
  ]),
});
it("selects each VNet's own Managed ASG on both Rule sides, and uses only IPs in a PE Zone", () => {
  const translated = createTranslationSnapshot(base, inventory);
  for (const [z, local, remote, ip] of [
    [west, "asg-west", "asg-east", "10.1.0.6"],
    [east, "asg-east", "asg-west", "10.1.0.5"],
    [pe, "", "", "10.1.0.5"],
  ] as const) {
    const nsg = present(translated.nsgs.find((n) => n.zoneId === z.id));
    for (const [direction, side, id] of [
      ["inbound", "source", "in-"],
      ["outbound", "destination", "out-"],
    ] as const) {
      const rows = nsg[direction].filter(
        (r) => r.origin.kind === "rule" && r.origin.ruleId === id + z.id,
      );
      const values = rows.flatMap((r) => r[side]);
      if (local) {
        expect(values).toContain(local);
        expect(values).not.toContain(remote);
      } else
        expect(values).not.toEqual(
          expect.arrayContaining([expect.stringMatching(/^asg-/)]),
        );
      expect(values).toContain(ip);
      expect(values).toContain("10.2.0.4");
      expect(values).toContain("fd00::5");
      expect(armSecurityRules(nsg)).not.toHaveLength(0);
    }
  }
  expect([...pinnedAsgMembers(inventory, base.addresses)]).toEqual([
    ["asg-west", ["10.1.0.5"]],
    ["asg-east", ["10.1.0.6"]],
  ]);
});
it("plans a deployed NSG repair with its pinned Managed ASG while comparing the other policies", () => {
  const stored = createTranslationSnapshot(base, inventory);
  const deployed = structuredClone(versionWriteState(stored));
  const input = {
    baseline: base,
    candidate: base,
    stored,
    deployed: {
      ...deployed,
      nsgs: deployed.nsgs.map((nsg) =>
        nsg.managedNsgId === west.managedNsgId ? { ...nsg, inbound: [] } : nsg,
      ),
    },
    observedVnets: [],
    edits: [],
    toolPaths: { reviewKey: "restore-west-policy", paths: [] },
  };
  const compare = vi.fn(equalPolicyRules);
  const result = computeDraftPreview(input, undefined, compare);
  expect(result).toStrictEqual(computeDraftPreview(input));
  expect(result.status).toBe("ready");
  if (result.status !== "ready") throw new Error(result.reason);
  expect(result.plan.writes).toEqual([
    {
      id: "nsg:" + west.managedNsgId,
      resourceId: west.managedNsgId,
      kind: "updateNsg",
    },
  ]);
  expect(compare.mock.calls.map(([policy]) => policy.managedNsgId)).toContain(
    east.managedNsgId,
  );
});

it("includes member Zones and immutable NIC identities on an object-only membership edit", () => {
  const old = createTranslationSnapshot(
    { ...base, rules: [], addresses: [] },
    inventory,
  );
  const result = translateIncremental(old, { ...base, rules: [] }, inventory);
  expect(result.preview.affectedZoneIds).toEqual(zones.map((z) => z.id).sort());
  expect(
    result.preview.managedAsgs?.map(
      (c) => "after" in c && [c.after.id, c.after.members.map((w) => w.id)],
    ),
  ).toEqual([
    ["asg-west", ["nic-a"]],
    ["asg-east", ["nic-b"]],
  ]);
  expect(result.preview.nsgs).toEqual([]);
});
it("limits IPv4 memberships using pinned external memberships and counts IPv4 configurations only", () => {
  const first = present(workloads[0]);
  expect(() => {
    membershipLimitFindings({
      ...base,
      addresses: [{ ...asg, workloads: [{ ...first, existingIpv4Asgs: 19 }] }],
    });
  }).not.toThrow();
  expect(() => {
    membershipLimitFindings({
      ...base,
      addresses: [{ ...asg, workloads: [{ ...first, existingIpv4Asgs: 20 }] }],
    });
  }).toThrow(/21 asgsPerIpConfiguration/);
  const many = Array.from({ length: 4001 }, (_, i) => ({
    ...first,
    id: String(i),
  }));
  expect(() => {
    membershipLimitFindings({
      ...base,
      addresses: [{ ...asg, workloads: many }],
    });
  }).toThrow(/4001 ipConfigurationsPerAsg/);
});

it("binds PE-only before and after review to the changed member Zones; an unused rename has no Zone", () => {
  const original = createTranslationSnapshot({ ...base, rules: [] }, inventory);
  const renamed = translateIncremental(
    original,
    { ...base, rules: [], addresses: [{ ...asg, name: "Renamed" }] },
    inventory,
  );
  expect(renamed.preview.affectedZoneIds).toEqual([]);
  const onlyNics = translateIncremental(
    original,
    {
      ...base,
      rules: [],
      addresses: [
        { ...asg, workloads: workloads.filter((w) => w.kind === "nic") },
      ],
    },
    inventory,
  );
  expect(onlyNics.preview.managedAsgs).toBeUndefined();
  expect(onlyNics.preview.privateEndpoints).toEqual([
    { kind: "removed", before: { objectId: asg.id, member: workloads[2] } },
  ]);
  expect(onlyNics.preview.affectedZoneIds).toEqual([pe.id]);
});
