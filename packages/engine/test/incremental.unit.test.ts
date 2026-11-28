import {
  anyAddress,
  anyService,
  ruleBaseSchema,
  type RuleBase,
} from "@nsgfw/model";
import { expect, it } from "vitest";
import {
  createTranslationSnapshot,
  translateIncremental,
  translateWithDiagnostics,
  type PlacementInventory,
} from "../src/index.js";
import {
  compact,
  example,
  inventory,
  present,
  rule,
  zone,
} from "./preview-fixture.js";

function generator(seed: number) {
  let state = seed;
  return (bound: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 0x100000000) * bound);
  };
}

it.each([1, 17, 41, 92, 713, 2026, 65537, 0xdeadbeef])(
  "seed %i: every incremental Version equals a full translation from the same deployed priorities",
  (seed) => {
    const pick = generator(seed);
    const base = example();
    for (let i = 0; i < 3 + pick(4); i++)
      base.zones.push(zone("z" + String(i), `10.2.${String(i)}.0/24`, "other"));
    const refs = [
      ...base.zones.map((z) => z.id),
      anyAddress.id,
      "clients",
      "network",
      "range",
      "nested",
      "host",
      "internet",
    ];
    for (let i = 0; i < 16; i++) {
      const r = rule(
        "r" + String(i),
        present(refs[pick(refs.length)]),
        present(refs[pick(refs.length)]),
        pick(2) ? "ports" : anyService.id,
      );
      if (pick(3) === 1) r.destination.push(present(refs[pick(refs.length)]));
      r.action = pick(2) ? "allow" : "deny";
      base.rules.push(r);
    }
    base.rules.push(
      { ...rule("bound", "web", "nested", "ports"), action: "deny" },
      rule("earlier", "web", "nested", "ports"),
    );
    const facts = inventory(base.zones);
    const original = createTranslationSnapshot(base, facts);
    const olderPriorities = original.nsgs.map((n) => {
      const prior = (d: "inbound" | "outbound") =>
        n[d]
          .filter((r) => r.origin.kind === "rule")
          .map((r, i) => ({ name: r.name, priority: 140 + i * 13 }));
      return {
        managedNsgId: n.managedNsgId,
        inbound: prior("inbound"),
        outbound: prior("outbound"),
      };
    });
    let previous = createTranslationSnapshot(base, facts, olderPriorities);
    expect(previous.nsgs).not.toEqual(original.nsgs);
    function compare(next: RuleBase, input: PlacementInventory) {
      const full = translateWithDiagnostics(next, input, previous.nsgs);
      const step = translateIncremental(previous, next, input);
      expect(step.snapshot.nsgs).toEqual(full.nsgs);
      expect(step.preview.usage).toEqual(full.usage);
      previous = step.snapshot;
    }
    function edit(change: (b: RuleBase) => void) {
      const next = structuredClone(previous.base);
      change(next);
      compare(ruleBaseSchema.parse(next), previous.inventory);
    }
    function adopt(change: Partial<PlacementInventory>) {
      compare(previous.base, { ...previous.inventory, ...change });
    }
    edit((next) => {
      next.rules.splice(pick(5), 0, rule("insert", "api", "app", "ports"));
    });
    edit((next) => {
      next.rules.unshift(present(next.rules.splice(6, 1)[0]));
    });
    edit((next) => {
      present(next.rules[pick(5)]).enabled = false;
    });
    edit((next) => {
      next.rules.splice(pick(5), 1);
    });
    edit((next) => {
      const s = present(next.services[0]);
      if ("ports" in s) s.ports.to += 1 + pick(40);
    });
    edit((next) => {
      const a = present(next.addresses.find((a) => a.id === "host"));
      if (a.kind === "ip") a.address = "10.1.3.5";
    });
    edit((next) => {
      const a = present(next.addresses.find((a) => a.id === "group"));
      if (a.kind === "addressGroup") a.members.push("clients");
    });
    adopt({
      subnets: facts.subnets.map((s) =>
        s.id === "unmanaged" ? { ...s, prefixes: ["10.1.3.0/24"] } : s,
      ),
    });
    adopt({
      vnets: [{ ...present(facts.vnets[0]), addressSpaces: ["10.0.0.0/8"] }],
    });
    adopt({
      subnets: facts.subnets.map((s) =>
        s.id === "subnet-db"
          ? {
              ...s,
              privateEndpointIps: ["10.1.3.5"],
              privateEndpointNetworkPolicies: "Disabled",
            }
          : s,
      ),
    });
    adopt({
      privateEndpointSubnetIds: ["subnet-app"],
      outsideZonePrefixes: ["10.1.2.0/28"],
    });
    edit((next) => {
      present(next.zones[1]).settings.extraPrefixes.push("10.2.1.0/24");
    });
    edit((next) => {
      const a = present(next.addresses.find((a) => a.id === "host"));
      if (a.kind === "ip") a.vnetBinding = ["other"];
    });
    const overlap = zone("overlap", "10.1.3.0/24", "other");
    compare(
      { ...previous.base, zones: [...previous.base.zones, overlap] },
      {
        ...previous.inventory,
        subnets: [
          ...present(previous.inventory.subnets),
          {
            id: overlap.subnetId,
            vnetId: overlap.vnetId,
            prefixes: overlap.prefixes,
          },
        ],
      },
    );
    edit((next) => {
      next.zones.pop();
    });
    edit((next) => {
      next.internalAddressSpace = [];
      present(next.zones[0]).settings.egressPosture = "strict";
    });
    adopt({
      applicationGatewayV2SubnetIds: ["SUBNET-WEB"],
      projectedUsage: [
        {
          managedNsgId: "nsg-app",
          resourceId: "spoke",
          limit: "nsgsPerRegion",
          count: 100,
        },
      ],
    });
    adopt({
      subnets: facts.subnets.map((s) =>
        s.id === "subnet-app" ? { ...s, prefixes: ["10.7.0.0/24"] } : s,
      ),
    });
  },
);

it("a new overlapping managed Zone outside the destination binding invalidates the distant source's egress proof", () => {
  const deny = { ...rule("deny", "web", "nested"), action: "deny" as const };
  const base = example([rule("open", "web", "nested"), deny]);
  const previous = createTranslationSnapshot(base, compact);
  expect(
    present(previous.nsgs[0]).outbound.filter((r) => r.origin.kind === "rule"),
  ).toEqual([]);
  const next = {
    ...base,
    zones: [...base.zones, zone("other", "10.1.2.0/24", "other-vnet")],
  };
  const result = translateIncremental(previous, next, compact);
  expect(result.translatedNsgIds).toEqual(["nsg-web", "nsg-other"]);
  expect(result.snapshot.nsgs[1]).toBe(previous.nsgs[1]);
  expect(
    present(result.snapshot.nsgs[0])
      .outbound.filter((r) => r.origin.kind === "rule")
      .map((r) => r.access),
  ).toEqual(["allow", "deny"]);
  expect(result.snapshot.nsgs).toEqual(
    translateWithDiagnostics(next, compact, previous.nsgs).nsgs,
  );
  const removed = translateIncremental(result.snapshot, base, compact);
  expect(removed.translatedNsgIds).toEqual(["nsg-web"]);
  expect(removed.snapshot.nsgs).toEqual(previous.nsgs);
});

it("keeps per-family deny proof when a symbolic destination already reaches outside", () => {
  const deny = {
    ...rule("deny", "web", "nested"),
    action: "deny" as const,
    destination: ["nested", "internet"],
  };
  const base = example([deny]);
  const previous = createTranslationSnapshot(base, compact);
  const facts = { ...compact, outsideZonePrefixes: ["10.1.2.5/32"] };
  const step = translateIncremental(previous, base, facts);
  expect(step.translatedNsgIds).toEqual(["nsg-web"]);
  expect(
    present(step.snapshot.nsgs[0]).outbound.filter(
      (r) => r.origin.kind === "rule",
    ),
  ).toHaveLength(2);
  expect(step.snapshot.nsgs).toEqual(
    translateWithDiagnostics(base, facts, previous.nsgs).nsgs,
  );
});

it("approves a disabled VNet reference with missing pinned facts without translating it", () => {
  const base = example([{ ...rule("off", "network", "db"), enabled: false }]);
  const previous = createTranslationSnapshot(base, compact);
  const next = structuredClone(base);
  present(next.rules[0]).comment = "Historical selector";
  const step = translateIncremental(previous, next, compact);
  expect(step.preview.affectedZoneIds).toEqual(["api", "db"]);
  expect(step.translatedNsgIds).toEqual([]);
});

it("reconsiders an unchanged elided allow when an edited later deny starts to overlap it", () => {
  const base = example([
    rule("allow", "web", "app"),
    { ...rule("deny", "web", "app"), action: "deny" },
  ]);
  base.addresses.push({
    id: "external",
    name: "External",
    kind: "ip",
    address: "203.0.113.5",
  });
  const previous = createTranslationSnapshot(base, compact);
  const outbound = (nsgs: typeof previous.nsgs) =>
    present(nsgs[0]).outbound.flatMap((r) =>
      r.origin.kind === "rule" ? [r.origin.ruleId] : [],
    );
  expect(outbound(previous.nsgs)).toEqual([]);
  const next = structuredClone(base);
  present(next.rules[1]).destination.push("external");
  const updated = translateIncremental(previous, next, compact);
  expect(outbound(updated.snapshot.nsgs)).toEqual(["allow", "deny"]);
  expect(updated.snapshot.nsgs).toEqual(
    translateWithDiagnostics(next, compact, previous.nsgs).nsgs,
  );
});

it("includes old and new destination Coverage after an indirect Address group edit", () => {
  const base = example([rule("1", "api", "nested")]);
  const previous = createTranslationSnapshot(base, compact);
  const next = structuredClone(base);
  const member = present(next.addresses.find((a) => a.kind === "ip"));
  member.address = "10.1.3.5";
  const result = translateIncremental(previous, next, compact);
  expect(result.preview.affectedZoneIds).toEqual(["api", "app", "db"]);
  expect(result.translatedNsgIds).toEqual(["nsg-app", "nsg-db", "nsg-api"]);
  expect(result.snapshot.nsgs).toEqual(
    translateWithDiagnostics(next, compact, previous.nsgs).nsgs,
  );
});

it("rechecks a distant deny when a Zone moves away from a subnet with presence-only endpoint facts", () => {
  const base = example([{ ...rule("deny", "web", "nested"), action: "deny" }]);
  const facts = { ...compact, privateEndpointSubnetIds: ["subnet-app"] };
  const previous = createTranslationSnapshot(base, facts);
  const next = structuredClone(base);
  present(next.zones[1]).subnetId = "replacement-app-subnet";
  const result = translateIncremental(previous, next, facts);
  expect(result.translatedNsgIds).toEqual(["nsg-web", "nsg-app"]);
  expect(result.preview.affectedZoneIds).toEqual(["app", "web"]);
  expect(result.snapshot.nsgs).toEqual(
    translateWithDiagnostics(next, facts, previous.nsgs).nsgs,
  );
});
