import { expect, it } from "vitest";
import { ruleBaseSchema, type Rule, type Zone } from "@nsgfw/model";
import {
  createTranslationSnapshot,
  referenceAdoptable,
  translateDraft,
  type PlacementInventory,
} from "../src/index.js";
import { compact, rule, zone } from "./preview-fixture.js";

const resource =
  "/subscriptions/00000000-0000-4000-8000-000000000001/resourcegroups/net/providers/microsoft.network/";
const asgId = resource + "applicationsecuritygroups/aks";
const nodes = zone("nodes", "10.1.1.0/24");
const same = zone("same", "10.1.2.0/24");
const remote = zone("remote", "10.2.1.0/24", "other-spoke");
const zones = [nodes, same, remote];

const member = (name: string, ...addresses: string[]) => ({
  id: resource + "networkinterfaces/" + name,
  addresses: addresses.map((address) => ({
    subnetId: nodes.subnetId,
    address,
  })),
});
type Member = ReturnType<typeof member>;
interface AdoptOptions {
  addresses?: unknown[];
  zones?: Zone[];
}

function inventory(
  members: Member[],
  endpoints: string[] = [],
): PlacementInventory {
  return {
    ...compact,
    externalAsgs: [{ id: asgId, members, ipv6OnlyMemberIds: [] }],
    subnets: zones.map((z) => ({
      id: z.subnetId,
      vnetId: z.vnetId,
      prefixes: [...z.prefixes, `fd00:${String(z.id.length)}::/64`],
      asgUnsupported: false,
    })),
    privateEndpointSubnetIds: endpoints,
  };
}

function adopt(
  rules: Rule[],
  before: PlacementInventory,
  after: PlacementInventory,
  { addresses = [], zones: placed = zones }: AdoptOptions = {},
) {
  const baseline = ruleBaseSchema.parse({
    zones: placed,
    addresses: [
      { id: "aks", kind: "externalAsg", name: "AKS", asgId },
      ...addresses,
    ],
    rules,
    services: [],
    serviceGroups: [],
  });
  return translateDraft({
    baseline,
    candidate: baseline,
    stored: createTranslationSnapshot(baseline, before),
    candidateInventory: after,
    inventoryAdopt: true,
    edits: [],
  });
}

const toSame = (action: Rule["action"]) => ({
  ...rule("nodes", "aks", same.id),
  action,
});
const node = member("node-1", "10.1.1.5");
const dual = member("node-1", "10.1.1.5", "fd00:5::5");
const joined = member("node-2", "10.1.1.6", "fd00:5::6");
const join = [{ asgId, ipv6: ["fd00:5::6"] }];

it.each([
  ["allow", "first", [same.managedNsgId], true],
  ["allow", "last", [same.managedNsgId], true],
  // The source NSG takes the deny as well while the Zone holds a private
  // endpoint that no NSG may filter.
  ["deny", "first", [nodes.managedNsgId, same.managedNsgId], true],
  // Dropping that deny from the source NSG again weakens it there.
  ["deny", "last", [nodes.managedNsgId, same.managedNsgId], false],
] as const)(
  "adopts the switch between ASG references and member IPs only where no NSG opens (%s, %s private endpoint)",
  (action, endpoint, changed, adoptable) => {
    const without = inventory([node]);
    const withEndpoint = inventory([node], [same.subnetId]);
    const result =
      endpoint === "first"
        ? adopt([toSame(action)], without, withEndpoint)
        : adopt([toSame(action)], withEndpoint, without);
    expect(result.preview.nsgs.map((n) => n.managedNsgId)).toEqual(changed);
    expect(referenceAdoptable(result, { switchedZoneIds: [same.id] })).toBe(
      adoptable,
    );
  },
);

it("refuses a switch whose reference may stand for other members than the candidate records", () => {
  const switched = (members: Member[]) =>
    adopt(
      [toSame("deny")],
      inventory(members),
      inventory(members, [same.subnetId]),
    );
  expect(
    referenceAdoptable(switched([node]), {
      switchedZoneIds: [same.id],
      unsettledAsgIds: [asgId.toUpperCase()],
    }),
  ).toBe(false);
  // The reference may match the IPv6 address of a dual-stack member.
  expect(
    referenceAdoptable(switched([dual]), { switchedZoneIds: [same.id] }),
  ).toBe(false);
});

it.each([
  ["allow", [node]],
  ["allow", [dual]],
  ["deny", [dual]],
] as const)(
  "adopts the IPv6 addresses of a new dual-stack member whose IPv4 address the reference lets in (%s, %j)",
  (action, members) => {
    const result = adopt(
      [toSame(action)],
      inventory([...members]),
      inventory([...members, joined]),
    );
    expect(result.preview.nsgs.length).toBeGreaterThan(0);
    expect(
      referenceAdoptable(result, { switchedZoneIds: [], joins: join }),
    ).toBe(true);
    expect(referenceAdoptable(result, { switchedZoneIds: [] })).toBe(
      action === "deny",
    );
    // A switch on the same NSG cannot keep its rows outside IPv6.
    expect(
      referenceAdoptable(result, { switchedZoneIds: [same.id], joins: join }),
    ).toBe(false);
  },
);

it("keeps a new dual-stack member for Approval where its IPv4 address goes through the IP fallback", () => {
  for (const [rules, endpoints] of [
    [[rule("remote", "aks", remote.id)], []],
    [[toSame("allow")], [same.subnetId]],
  ] as const) {
    const result = adopt(
      [...rules],
      inventory([dual], [...endpoints]),
      inventory([dual, joined], [...endpoints]),
    );
    expect(result.preview.nsgs.length).toBeGreaterThan(0);
    expect(
      referenceAdoptable(result, { switchedZoneIds: [], joins: join }),
    ).toBe(false);
  }
});

it("adopts a new dual-stack member that the IP fallback only denies", () => {
  for (const [rules, endpoints] of [
    [[{ ...rule("remote", "aks", remote.id), action: "deny" as const }], []],
    [[toSame("deny")], [same.subnetId]],
  ] as const) {
    const result = adopt(
      [...rules],
      inventory([dual], [...endpoints]),
      inventory([dual, joined], [...endpoints]),
    );
    expect(result.preview.nsgs.length).toBeGreaterThan(0);
    expect(
      referenceAdoptable(result, { switchedZoneIds: [], joins: join }),
    ).toBe(true);
  }
});

const webAsg = resource + "applicationsecuritygroups/asg-web";
const web = {
  id: "web",
  name: "Web",
  kind: "managedAsg",
  workloads: [
    {
      id: resource + "networkinterfaces/web-1",
      kind: "nic",
      name: "web-1",
      environmentId: "example",
      vnetId: "spoke",
      managedAsgId: webAsg,
      addresses: [{ subnetId: nodes.subnetId, address: "10.1.1.7" }],
    },
  ],
};
const toSameFromWeb = rule("web", "web", same.id);

it.each(["first", "last"] as const)(
  "adopts the switch next to a Managed ASG reference only while that Managed ASG has no open Drift (%s private endpoint)",
  (endpoint) => {
    const without = inventory([node]);
    const withEndpoint = inventory([node], [same.subnetId]);
    const result =
      endpoint === "first"
        ? adopt([toSameFromWeb], without, withEndpoint, { addresses: [web] })
        : adopt([toSameFromWeb], withEndpoint, without, { addresses: [web] });
    expect(result.preview.nsgs.map((n) => n.managedNsgId)).toEqual([
      same.managedNsgId,
    ]);
    const rows = JSON.stringify([result.previous.nsgs, result.snapshot.nsgs]);
    expect(rows).toContain(webAsg);
    expect(rows).toContain("10.1.1.7");
    expect(referenceAdoptable(result, { switchedZoneIds: [same.id] })).toBe(
      true,
    );
    // Azure may hold members in the Managed ASG that the Version does not.
    expect(
      referenceAdoptable(result, {
        switchedZoneIds: [same.id],
        unsettledAsgIds: [webAsg.toUpperCase()],
      }),
    ).toBe(false);
  },
);

it("keeps a dual-stack join for Approval on an NSG that references a Managed ASG with open Drift", () => {
  const result = adopt(
    [toSame("allow"), toSameFromWeb],
    inventory([dual]),
    inventory([dual, joined]),
    { addresses: [web] },
  );
  expect(result.preview.nsgs.map((n) => n.managedNsgId)).toContain(
    same.managedNsgId,
  );
  expect(referenceAdoptable(result, { switchedZoneIds: [], joins: join })).toBe(
    true,
  );
  expect(
    referenceAdoptable(result, {
      switchedZoneIds: [],
      joins: join,
      unsettledAsgIds: [webAsg],
    }),
  ).toBe(false);
});

it("refuses a switch whose External ASG holds a member only on IPv6 IP configurations", () => {
  const ipv6Only = (endpoints: string[]): PlacementInventory => ({
    ...inventory([node], endpoints),
    externalAsgs: [
      {
        id: asgId,
        members: [node],
        ipv6OnlyMemberIds: [resource + "networkinterfaces/node-6"],
      },
    ],
  });
  const result = adopt(
    [toSame("allow")],
    ipv6Only([]),
    ipv6Only([same.subnetId]),
  );
  expect(result.preview.nsgs.map((n) => n.managedNsgId)).toEqual([
    same.managedNsgId,
  ]);
  expect(referenceAdoptable(result, { switchedZoneIds: [same.id] })).toBe(
    false,
  );
});

it("refuses a switch whose External ASG holds a member without known addresses", () => {
  // An ASG recorded without members places no rows, so nothing switches.
  const legacy = (endpoints: string[]): PlacementInventory => ({
    ...inventory([], endpoints),
    externalAsgs: [{ id: asgId, addresses: ["10.1.1.5"] }],
  });
  expect(
    adopt([toSame("allow")], legacy([]), legacy([same.subnetId])).preview.nsgs,
  ).toEqual([]);
  const unknown = { id: resource + "networkinterfaces/node-x", addresses: [] };
  const result = adopt(
    [toSame("allow")],
    inventory([node, unknown]),
    inventory([node, unknown], [same.subnetId]),
  );
  expect(result.preview.nsgs.map((n) => n.managedNsgId)).toEqual([
    same.managedNsgId,
  ]);
  expect(referenceAdoptable(result, { switchedZoneIds: [same.id] })).toBe(
    false,
  );
});

it.each([
  [[node], true],
  [[dual], false],
] as const)(
  "adopts the switch of an outbound row whose destination is the ASG under strict egress only while the ASG stays outside IPv6 (%j)",
  (members, adoptable) => {
    const strict = {
      ...same,
      settings: { ...same.settings, egressPosture: "strict" as const },
    };
    const placed = { zones: [nodes, strict, remote] };
    const result = adopt(
      [rule("out", same.id, "aks")],
      inventory([...members]),
      inventory([...members], [same.subnetId]),
      placed,
    );
    const switched = result.preview.nsgs.find(
      (n) => n.managedNsgId === same.managedNsgId,
    );
    if (!switched) throw new Error("Missing switched NSG");
    const before = result.previous.nsgs.find(
      (n) => n.managedNsgId === same.managedNsgId,
    );
    expect(JSON.stringify(before?.outbound)).toContain(asgId);
    expect(referenceAdoptable(result, { switchedZoneIds: [same.id] })).toBe(
      adoptable,
    );
  },
);

it("refuses a switch on a Zone whose NSG references an ASG outside IPv6 next to one that may match IPv6 addresses", () => {
  const otherId = resource + "applicationsecuritygroups/other";
  const other = (...addresses: string[]) => ({
    id: otherId,
    members: [member("other-1", ...addresses)],
    ipv6OnlyMemberIds: [],
  });
  const both = (
    second: ReturnType<typeof other>,
    endpoints: string[] = [],
  ) => ({
    ...inventory([node], endpoints),
    externalAsgs: [
      { id: asgId, members: [node], ipv6OnlyMemberIds: [] },
      second,
    ],
  });
  const switched = (second: ReturnType<typeof other>) =>
    adopt(
      [toSame("allow"), rule("other", "other", same.id)],
      both(second),
      both(second, [same.subnetId]),
      {
        addresses: [
          { id: "other", kind: "externalAsg", name: "Other", asgId: otherId },
        ],
      },
    );
  expect(
    referenceAdoptable(switched(other("10.1.1.8")), {
      switchedZoneIds: [same.id],
    }),
  ).toBe(true);
  expect(
    referenceAdoptable(switched(other("10.1.1.8", "fd00:5::8")), {
      switchedZoneIds: [same.id],
    }),
  ).toBe(false);
});
