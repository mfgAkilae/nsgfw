import { expect, it, vi } from "vitest";
import { ruleBaseSchema, type RuleBase, type Zone } from "@nsgfw/model";
import { prepareObject, type ObjectEdit } from "../src/object-edits.js";
import { freezeJson } from "../src/retained-json.js";

const zone = (i: number, overrides: Partial<Zone> = {}): Zone => ({
  id: "zone-" + String(i),
  name: "Zone " + String(i),
  environmentId: "env",
  subnetId: "subnet-" + String(i),
  vnetId: "vnet",
  managedNsgId: "nsg-" + String(i),
  prefixes: ["10." + String(i) + ".0.0/24"],
  settings: {
    egressPosture: "strict",
    extraPrefixes: [],
    inheritedDefaults: {
      inboundFromVirtualNetwork: true,
      outboundToVirtualNetwork: true,
      outboundToInternet: true,
    },
  },
  ...overrides,
});

function base(zones: Zone[]): Omit<RuleBase, "internalAddressSpace"> {
  return {
    rules: [
      {
        id: "rule",
        name: "Rule",
        source: ["tier"],
        destination: ["zone-1"],
        service: ["builtin:any-service"],
        action: "allow",
        enabled: true,
        owner: { kind: "group", id: "network-team" },
        comment: "",
        ticketReference: "",
      },
    ],
    zones,
    addresses: [
      { id: "tier", name: "Tier", kind: "managedAsg", workloads: [] },
      {
        id: "group",
        name: "Group",
        kind: "addressGroup",
        members: ["tier", "zone-2"],
      },
    ],
    services: [],
    serviceGroups: [],
  };
}

const workload = {
  id: "nic",
  kind: "nic",
  name: "nic",
  environmentId: "env",
  vnetId: "vnet",
  addresses: [{ subnetId: "subnet-1", address: "10.1.0.4" }],
};
const edits: ObjectEdit[] = [
  {
    verb: "object",
    action: "edit",
    collection: "addresses",
    id: "tier",
    value: {
      id: "tier",
      name: "Tier",
      kind: "managedAsg",
      workloads: [workload],
    },
  },
  {
    verb: "object",
    action: "edit",
    collection: "addresses",
    id: "tier",
    value: { id: "tier", name: "Tier", kind: "managedAsg", workloads: [] },
  },
  {
    verb: "object",
    action: "edit",
    collection: "addresses",
    id: "tier",
    value: { id: "tier", name: "Zone 3", kind: "managedAsg", workloads: [] },
  },
  {
    verb: "object",
    action: "edit",
    collection: "addresses",
    id: "tier",
    value: {
      id: "tier",
      name: "Tier",
      kind: "managedAsg",
      workloads: [{ ...workload, addresses: [] }],
    },
  },
  {
    verb: "object",
    action: "edit",
    collection: "addresses",
    id: "group",
    value: { id: "group", name: "Group", kind: "addressGroup", members: ["x"] },
  },
  {
    verb: "object",
    action: "create",
    collection: "addresses",
    id: "block",
    value: {
      id: "block",
      name: "Block",
      kind: "cidr",
      prefix: "198.51.100.1/24",
      vnetBinding: [],
    },
  },
  { verb: "object", action: "delete", collection: "addresses", id: "tier" },
];

it("prepares object edits on frozen Zones as on writable ones", () => {
  const variants = [
    [zone(1), zone(2), zone(3)],
    // A Zone the full validator rejects, and one it changes with a default.
    [zone(1), zone(2), zone(3, { prefixes: ["10.3.0.1/24"] })],
    [
      zone(1),
      zone(2),
      zone(3, {
        settings: { ...zone(3).settings, egressPosture: undefined },
      } as unknown as Partial<Zone>),
    ],
    [zone(1), zone(2), zone(2, { id: "zone-3" })],
  ];
  for (const zones of variants)
    for (const edit of edits) {
      const writable = prepareObject(base(structuredClone(zones)), edit, []);
      const frozen = structuredClone(zones);
      freezeJson(frozen);
      // The second call reads the remembered Zone results.
      for (let i = 0; i < 2; i++)
        expect(prepareObject(base(frozen), edit, [])).toStrictEqual(writable);
    }
});

it("skips the full Rule base parse only while every Zone is frozen", () => {
  const zones = [zone(1), zone(2), zone(3)];
  freezeJson(zones);
  const full = vi.spyOn(ruleBaseSchema, "safeParse");
  try {
    for (const edit of edits) prepareObject(base(zones), edit, []);
    expect(full).not.toHaveBeenCalled();
    // A Zone operation in the draft adds one writable Zone.
    for (const edit of edits.slice(0, 1))
      prepareObject(base([...zones, zone(4)]), edit, []);
    expect(full).toHaveBeenCalledOnce();
  } finally {
    full.mockRestore();
  }
});
