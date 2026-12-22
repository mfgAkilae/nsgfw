import { ruleBaseSchema, type Rule, type Workload } from "@nsgfw/model";
import { expect, it } from "vitest";
import {
  createTranslationSnapshot,
  translateIncremental,
  type PlacementInventory,
} from "../src/index.js";
import { present, rule, zone } from "./preview-fixture.js";

// Small random estates around Step 5: denies toward Zones, ASG objects and
// prefixes, private endpoints and unmanaged subnets that reuse a Zone's range.
// A seed always gives the same estate and the same edit.
function random(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const chance = (p: number) => next() < p;
  const pick = <T>(items: readonly T[]) =>
    present(items[Math.floor(next() * items.length)]);
  return { chance, pick };
}

type Subnet = NonNullable<PlacementInventory["subnets"]>[number];

function estate(seed: number) {
  const { chance, pick } = random(seed);
  let host = 3;
  const address = (s: Subnet) =>
    present(s.prefixes[0]).replace("0/24", String(++host));
  const subnets: Subnet[] = [1, 2, 3, 4, 5, 6].map((i) => {
    const vnetId = pick(["v1", "v2"]);
    const prefix = vnetId === "v1" ? "10.1" : "10.2";
    const subnet = {
      id: `subnet-z${String(i)}`,
      vnetId,
      region: "westeurope",
      prefixes: [
        `${prefix}.${String(i)}.0/24`,
        ...(chance(0.3) ? [`fd00:${prefix.slice(3)}:0:${String(i)}::/64`] : []),
      ],
      asgUnsupported: chance(0.15),
      privateEndpointNetworkPolicies: pick(["Enabled", "Disabled"] as const),
    };
    return {
      ...subnet,
      privateEndpointIps: chance(0.4) ? [address(subnet)] : [],
    };
  });
  // The last two subnets are not Zones.
  const zones = subnets.slice(0, 4).map((s, i) => ({
    ...zone(`z${String(i + 1)}`, "10.0.0.0/24", s.vnetId),
    prefixes: [...s.prefixes],
  }));
  for (const z of zones) if (chance(0.2)) z.settings.egressPosture = "strict";
  const workload = (objectId: string): Workload => {
    const subnet = pick(subnets);
    const v4 = address(subnet);
    const id = `w${String(host)}`;
    const v6 = subnet.prefixes[1]?.replace("::/64", `::${String(host)}`);
    const common = {
      id,
      name: id,
      environmentId: "example",
      vnetId: subnet.vnetId,
      addresses: [{ subnetId: subnet.id, address: v4 }],
    };
    if (chance(0.4)) return { ...common, kind: "privateEndpoint" };
    if (v6) common.addresses.push({ subnetId: subnet.id, address: v6 });
    return {
      ...common,
      kind: "nic",
      managedAsgId: `asg-${objectId}-${subnet.vnetId}`,
    };
  };
  const objects = ["m1", "m2"].map((id) => ({
    kind: "managedAsg" as const,
    id,
    name: id,
    workloads: [0, 1, 2].filter(() => chance(0.6)).map(() => workload(id)),
  }));
  const zoneIds = zones.map((z) => z.id);
  const selectors = [...zoneIds, "m1", "m2", "v1", "lower", "internet"];
  const newRule = (id: string): Rule => ({
    ...rule(id, pick([...zoneIds, "m1", "lower"]), pick(selectors)),
    destination: [...new Set([pick(selectors), pick(selectors)])],
    action: chance(0.75) ? "deny" : "allow",
  });
  const base = ruleBaseSchema.parse({
    zones,
    addresses: [
      ...objects,
      { kind: "vnet", id: "v1", name: "v1", vnetId: "v1" },
      { kind: "cidr", id: "lower", name: "lower", prefix: "10.2.0.0/22" },
      { kind: "serviceTag", id: "internet", name: "net", tag: "Internet" },
    ],
    services: [],
    serviceGroups: [],
    rules: ["r1", "r2", "r3", "r4"].map(newRule),
  });
  const inventory: PlacementInventory = {
    applicationGatewayV2SubnetIds: [],
    outsideZonePrefixes: [],
    vnets: [
      { id: "v1", addressSpaces: ["10.1.0.0/16"], peerings: [] },
      { id: "v2", addressSpaces: ["10.2.0.0/16"], peerings: [] },
    ],
    subnets,
  };

  const edited = structuredClone(base);
  const subnet = pick(subnets);
  const changed = (facts: Partial<Subnet>): PlacementInventory => ({
    ...inventory,
    subnets: subnets.map((s) => (s === subnet ? { ...s, ...facts } : s)),
  });
  const edits: Record<string, () => PlacementInventory> = {
    policy: () =>
      changed({
        privateEndpointNetworkPolicies:
          subnet.privateEndpointNetworkPolicies === "Enabled"
            ? "Disabled"
            : "Enabled",
      }),
    endpoint: () =>
      changed({
        privateEndpointIps: subnet.privateEndpointIps?.length
          ? []
          : [address(subnet)],
      }),
    asgSupport: () => changed({ asgUnsupported: !subnet.asgUnsupported }),
    reusedRange: () => ({
      ...inventory,
      subnets: [
        ...subnets,
        { id: "reused", vnetId: "v3", prefixes: [...subnet.prefixes] },
      ],
    }),
    members: () => {
      const object = present(edited.addresses[pick([0, 1])]);
      if (object.kind === "managedAsg")
        object.workloads = object.workloads.length
          ? object.workloads.slice(1)
          : [workload(object.id)];
      return inventory;
    },
    rule: () => {
      edited.rules[1] = newRule("r2");
      return inventory;
    },
    order: () => {
      edited.rules.reverse();
      return inventory;
    },
  };
  const kind = pick([
    "policy",
    "policy",
    "endpoint",
    "asgSupport",
    "reusedRange",
    "members",
    "rule",
    "order",
  ]);
  const next = present(edits[kind])();
  return { kind, base, inventory, edited, next };
}

it("translates 500 random edits to the NSGs of a full translation", () => {
  const different: string[] = [];
  for (let seed = 1; seed <= 500; seed++) {
    const { kind, base, inventory, edited, next } = estate(seed);
    const previous = createTranslationSnapshot(base, inventory);
    const full = createTranslationSnapshot(edited, next, previous.nsgs);
    const step = translateIncremental(previous, edited, next).snapshot;
    if (JSON.stringify(step.nsgs) !== JSON.stringify(full.nsgs))
      different.push(`seed ${String(seed)}: ${kind}`);
  }
  expect(different).toEqual([]);
}, 30_000);
