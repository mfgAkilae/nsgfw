import { expect, it } from "vitest";
import { ruleBaseSchema, type Rule } from "@nsgfw/model";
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
) {
  const baseline = ruleBaseSchema.parse({
    zones,
    addresses: [{ id: "aks", kind: "externalAsg", name: "AKS", asgId }],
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
