import { anyAddress } from "@nsgfw/model";
import { expect, it, vi } from "vitest";
import {
  closingAdoptEnvironments,
  createTranslationSnapshot,
  translateDraft,
  previewResources,
  translateIncremental,
  translateWithDiagnostics,
} from "../src/index.js";
import * as packing from "../src/packing.js";
import * as priorities from "../src/priorities.js";
import * as limits from "../src/limits.js";
import { dependencies, versionContext } from "../src/dependencies.js";
import {
  compact,
  example,
  inventory,
  present,
  rule,
  zone,
} from "./preview-fixture.js";

it.each([
  [anyAddress.id, "db", ["api", "db"]],
  ["web", "internet", ["web"]],
  ["app", "web", ["web"]],
] as const)("example 10: Approval for %s to %s", (src, dst, affected) => {
  const base = example();
  const previous = createTranslationSnapshot(base, compact);
  const next = translateIncremental(
    previous,
    { ...base, rules: [rule("1", src, dst)] },
    compact,
  );
  expect(next.preview.affectedZoneIds).toEqual(affected);
});

it.each([
  ["env-a", "env-a", ["env-a"]],
  ["env-b", "env-a", ["env-a", "env-b"]],
] as const)(
  "reports deduplicated closing Adopt Environments for %s and %s",
  (appEnvironment, dbEnvironment, expected) => {
    const baseline = example([rule("1", "web", "app"), rule("2", "app", "db")]);
    for (const item of baseline.zones) {
      item.environmentId =
        item.id === "app"
          ? appEnvironment
          : item.id === "db"
            ? dbEnvironment
            : "unchanged";
    }
    const result = translateDraft({
      baseline,
      candidate: { ...baseline, rules: [] },
      stored: createTranslationSnapshot(baseline, compact),
      edits: [],
    });
    expect(closingAdoptEnvironments(result)).toEqual(expected);
  },
);

it("example 18: a Service port edit changes one stable rule through a Service group", () => {
  const base = example([
    rule("1", "web", "app", "ports"),
    rule("2", "app", "db"),
  ]);
  const previous = createTranslationSnapshot(base, compact);
  const next = structuredClone(base);
  const service = present(next.services[0]);
  if ("ports" in service) service.ports.to = 8090;
  const { preview, snapshot, translatedNsgIds } = translateIncremental(
    previous,
    next,
    compact,
  );
  expect(preview.affectedZoneIds).toEqual(["app"]);
  expect(translatedNsgIds).toEqual(["nsg-web", "nsg-app"]);
  const row = (to: number) => ({
    direction: "inbound",
    rule: {
      name: "nsgfw-r1-in-5a053af7",
      priority: 2100,
      destinationPorts: { from: 8080, to },
    },
  });
  expect(preview.nsgs).toMatchObject([
    {
      managedNsgId: "nsg-app",
      kind: "changed",
      rules: [{ kind: "changed", before: row(8080), after: row(8090) }],
    },
  ]);
  expect(preview.associations).toEqual([]);
  expect(preview.usage).toEqual(
    translateWithDiagnostics(next, compact, previous.nsgs).usage,
  );
  expect(snapshot.nsgs[2]).toBe(previous.nsgs[2]);
});

it("separates metadata, Zone-only posture, and a change of Internal address space", () => {
  const base = example([rule("1", "web", "app")]);
  const previous = createTranslationSnapshot(base, compact);
  const comment = structuredClone(base);
  present(comment.rules[0]).comment = "Ticket confirmed";
  const edit = translateIncremental(previous, comment, compact);
  expect(edit.preview.affectedZoneIds).toEqual(["app"]);
  expect(edit.preview.nsgs).toEqual([]);
  expect(edit.translatedNsgIds).toEqual([]);
  const strict = structuredClone(base);
  present(strict.zones[0]).settings.egressPosture = "strict";
  expect(
    translateIncremental(previous, strict, compact).preview.affectedZoneIds,
  ).toEqual(["web"]);
  present(strict.zones[0]).settings.egressPosture = "destination-enforced";
  present(strict.zones[1]).settings.inheritedDefaults.outboundToInternet = true;
  expect(
    translateIncremental(previous, strict, compact).preview.affectedZoneIds,
  ).toEqual(["app"]);
  expect(
    translateIncremental(
      previous,
      { ...base, internalAddressSpace: [] },
      compact,
    ).preview.affectedZoneIds,
  ).toEqual(["app", "db", "web"]);
});

it("diffs NSG and child identities, swaps one subnet association, and reports an added and removed subnet", () => {
  const base = example([rule("1", "web", "app")]);
  const previous = createTranslationSnapshot(base, compact);
  const next = structuredClone(base);
  present(next.zones[0]).managedNsgId = "new-web-nsg";
  next.zones.splice(2, 1, zone("new", "10.1.8.0/24"));
  const { preview, snapshot } = translateIncremental(previous, next, compact);
  expect(preview.nsgs.map((n) => [n.managedNsgId, n.kind])).toEqual([
    ["nsg-web", "removed"],
    ["nsg-db", "removed"],
    ["new-web-nsg", "added"],
    ["nsg-new", "added"],
  ]);
  for (const n of preview.nsgs) {
    const source = n.kind === "added" ? snapshot : previous;
    const target = present(
      source.nsgs.find((x) => x.managedNsgId === n.managedNsgId),
    );
    expect(n.rules).toEqual(
      ["inbound", "outbound"].flatMap((d) =>
        target[d as "inbound" | "outbound"].map((r) => ({
          kind: n.kind,
          [n.kind === "added" ? "after" : "before"]: { direction: d, rule: r },
        })),
      ),
    );
  }
  expect(preview.associations).toEqual([
    {
      kind: "changed",
      before: { subnetId: "subnet-web", managedNsgId: "nsg-web" },
      after: { subnetId: "subnet-web", managedNsgId: "new-web-nsg" },
    },
    {
      kind: "removed",
      before: { subnetId: "subnet-db", managedNsgId: "nsg-db" },
    },
    {
      kind: "added",
      after: { subnetId: "subnet-new", managedNsgId: "nsg-new" },
    },
  ]);
  expect(preview.affectedZoneIds).toEqual(["db", "new", "web"]);
});

it("example 8: isolates priority-only moves and retains the actual moved Rule for Approval", () => {
  const base = example(["1", "2", "3", "4"].map((id) => rule(id, "web", "db")));
  const previous = createTranslationSnapshot(base, compact);
  const next = {
    ...base,
    rules: [present(base.rules[3]), ...base.rules.slice(0, 3)],
  };
  const { preview } = translateIncremental(previous, next, compact, ["4"]);
  expect(preview.nsgs).toHaveLength(1);
  expect(preview.nsgs[0]?.rules).toMatchObject([
    {
      kind: "renumbered",
      before: {
        direction: "inbound",
        rule: {
          name: "nsgfw-r4-in-d22ebb06",
          priority: 3288,
        },
      },
      after: {
        direction: "inbound",
        rule: { priority: 515 },
      },
    },
  ]);
  const disjoint = example([rule("a", "web", "app"), rule("b", "app", "db")]);
  const deployed = createTranslationSnapshot(disjoint, compact);
  const reordered = { ...disjoint, rules: disjoint.rules.toReversed() };
  expect(
    translateIncremental(deployed, reordered, compact, ["b"]).preview
      .affectedZoneIds,
  ).toEqual(["db"]);
  expect(
    translateIncremental(deployed, reordered, compact, ["a"]).preview
      .affectedZoneIds,
  ).toEqual(["app"]);
});

it("includes every possible Approval scope for a block move until the retained operations identify the moved Rules", () => {
  const a = rule("a", "web", "app");
  const b = rule("b", "web", "db");
  const c = rule("c", "web", "api");
  const base = example([a, b, c]);
  const previous = createTranslationSnapshot(base, compact);
  const after = { ...base, rules: [c, a, b] };
  const scopes = (ids?: string[]) =>
    translateIncremental(previous, after, compact, ids).preview.affectedZoneIds;
  expect(scopes()).toEqual(["api", "app", "db"]);
  expect(scopes(["a", "b"])).toEqual(["app", "db"]);
  expect(scopes(["c"])).toEqual(["api"]);
});

it("skips Rule scope resolution for a disjoint unmanaged prefix and checks both sides when the prefix overlaps", () => {
  const base = example([{ ...rule("deny", "web", "nested"), action: "deny" }]);
  const before = versionContext(base, compact);
  const oldScope = vi.spyOn(before, "ruleScope");
  const outside = versionContext(base, {
    ...compact,
    outsideZonePrefixes: ["198.51.100.7/32"],
  });
  const newScope = vi.spyOn(outside, "ruleScope");
  expect(dependencies(before, outside, []).targets.size).toBe(0);
  expect(oldScope).toHaveBeenCalledTimes(0);
  expect(newScope).toHaveBeenCalledTimes(0);

  const overlap = versionContext(base, {
    ...compact,
    outsideZonePrefixes: ["10.1.2.5/32"],
  });
  const overlappingScope = vi.spyOn(overlap, "ruleScope");
  expect(dependencies(before, overlap, []).targets).toEqual(new Set(["web"]));
  expect(oldScope).toHaveBeenCalledTimes(1);
  expect(overlappingScope).toHaveBeenCalledTimes(1);
});

it("counts the Zones that hold an External ASG object's members only when its switch for automatic adoption changes", () => {
  const base = example();
  const group =
    "/subscriptions/00000000-0000-0000-0000-000000000001/resourcegroups/rg/providers/microsoft.network/";
  const asgId = group + "applicationsecuritygroups/nodes";
  const object = {
    id: "nodes",
    name: "Nodes",
    kind: "externalAsg" as const,
    asgId,
  };
  const observed = {
    ...compact,
    externalAsgs: [
      {
        id: asgId,
        members: [
          {
            id: group + "networkinterfaces/node-1",
            addresses: [{ subnetId: "subnet-web", address: "10.1.1.10" }],
          },
        ],
        ipv6OnlyMemberIds: [],
      },
    ],
  };
  const version = (addresses: typeof base.addresses) =>
    versionContext({ ...base, addresses }, observed);
  const before = version(base.addresses);
  const created = version([...base.addresses, object]);
  const switched = version([
    ...base.addresses,
    { ...object, adoptMemberChanges: true },
  ]);
  expect([...dependencies(before, created, []).affected]).toEqual([]);
  expect([...dependencies(before, switched, []).affected]).toEqual(["web"]);
  expect([...dependencies(created, switched, []).affected]).toEqual(["web"]);
  expect([...dependencies(switched, created, []).affected]).toEqual(["web"]);
});

it("restores an elided deny from the unchanged destination NSG and selects the source on loss of endpoint filtering", () => {
  const deny = { ...rule("deny", "web", "nested"), action: "deny" as const };
  const base = example([deny]);
  const facts = inventory(base.zones);
  const before = createTranslationSnapshot(base, facts);
  const after = {
    ...facts,
    subnets: facts.subnets.map((s) =>
      s.id === "subnet-app"
        ? {
            ...s,
            privateEndpointIps: ["10.1.2.5"],
            privateEndpointNetworkPolicies: "Disabled" as const,
          }
        : s,
    ),
  };
  const incremental = translateIncremental(before, base, after);
  expect(incremental.snapshot.nsgs).toEqual(
    translateWithDiagnostics(base, after, before.nsgs).nsgs,
  );
  expect(incremental.preview.affectedZoneIds).toEqual(["app", "web"]);
  expect(incremental.preview.nsgs.map((n) => n.managedNsgId)).toEqual([
    "nsg-web",
  ]);
  const enabled = {
    ...after,
    subnets: after.subnets.map((s) => ({
      ...s,
      privateEndpointNetworkPolicies: "Enabled" as const,
    })),
  };
  const filtered = translateIncremental(incremental.snapshot, base, enabled);
  expect(filtered.translatedNsgIds).toEqual(["nsg-web"]);
  expect(filtered.snapshot.nsgs[1]).toBe(incremental.snapshot.nsgs[1]);
  expect(filtered.preview.nsgs[0]?.rules[0]?.kind).toBe("removed");
});

it("diffs against stored priorities and uses ARM identity for associations", () => {
  const base = example([rule("1", "web", "db")]);
  const previous = createTranslationSnapshot(base, compact);
  const after = structuredClone(previous);
  const named = present(
    present(after.nsgs[2]).inbound.find((r) => r.origin.kind === "rule"),
  );
  named.priority = 999;
  present(after.base.zones[0]).subnetId = "SUBNET-WEB";
  expect(previewResources(previous, after)).toMatchObject({
    nsgs: [
      {
        managedNsgId: "nsg-db",
        rules: [{ kind: "renumbered", after: { rule: { priority: 999 } } }],
      },
    ],
    associations: [],
  });
});

it("attributes adopted gateway posture to its Zone and keeps quota-only changes in the limit counts", () => {
  const base = example();
  const previous = createTranslationSnapshot(base, compact);
  const facts = {
    ...compact,
    applicationGatewayV2SubnetIds: ["SUBNET-API"],
    projectedUsage: [
      {
        managedNsgId: "nsg-app",
        resourceId: "region",
        limit: "nsgsPerRegion" as const,
        count: 42,
      },
    ],
  };
  const result = translateIncremental(previous, base, facts);
  expect(result.translatedNsgIds).toEqual(["nsg-app", "nsg-api"]);
  expect(result.preview.affectedZoneIds).toEqual(["api"]);
  expect(result.preview.nsgs.map((n) => n.managedNsgId)).toEqual(["nsg-api"]);
  expect(result.preview.usage).toEqual(
    translateWithDiagnostics(base, facts, previous.nsgs).usage,
  );
});

it("packs, ranks and measures one of 128 NSGs for a local edit, retaining every other stored NSG", () => {
  const base = example();
  base.zones = Array.from({ length: 128 }, (_, i) =>
    zone("z" + String(i), `10.1.${String(i)}.0/24`),
  );
  base.rules = base.zones.map((z) => rule("r" + z.id, z.id, z.id));
  const previous = createTranslationSnapshot(base, compact);
  const next = structuredClone(base);
  present(next.rules[47]).name = "Changed description";
  const packed = vi.spyOn(packing, "packRule");
  const ranked = vi.spyOn(priorities, "rankRules");
  const measured = vi.spyOn(limits, "measureNsg");
  try {
    const full = translateWithDiagnostics(next, compact, previous.nsgs);
    expect([
      packed.mock.calls.length,
      ranked.mock.calls.length,
      measured.mock.calls.length,
    ]).toEqual([256, 256, 128]);
    packed.mockClear();
    ranked.mockClear();
    measured.mockClear();
    const result = translateIncremental(previous, next, compact);
    expect([
      packed.mock.calls.length,
      ranked.mock.calls.length,
      measured.mock.calls.length,
    ]).toEqual([2, 2, 1]);
    expect(result.translatedNsgIds).toEqual(["nsg-z47"]);
    expect(result.snapshot.nsgs).toEqual(full.nsgs);
    expect(result.snapshot.usage).toEqual(full.usage);
    expect(
      result.snapshot.nsgs.filter((n, i) => n === previous.nsgs[i]),
    ).toHaveLength(127);
    // An older persisted snapshot can lack the optional pre-elision Rule index.
    const legacy = {
      base,
      inventory: compact,
      nsgs: previous.nsgs,
      usage: previous.usage,
    };
    expect(translateIncremental(legacy, next, compact).snapshot.nsgs).toEqual(
      full.nsgs,
    );
  } finally {
    vi.restoreAllMocks();
  }
});
