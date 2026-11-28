import { anyService, ruleBaseSchema, type Rule, type Zone } from "@nsgfw/model";
import { assert, expect, it } from "vitest";
import {
  translate,
  translateWithDiagnostics,
  TranslationValidationError,
  type PlacementInventory,
} from "../src/index.js";
import { measureNsg } from "../src/limits.js";
import { packRule } from "../src/packing.js";
import type { ProjectedUsage } from "../src/types.js";

const inventory: PlacementInventory = {
  applicationGatewayV2SubnetIds: [],
  outsideZonePrefixes: [],
};
const rule: Rule = {
  id: "1042",
  name: "HTTPS",
  source: ["web"],
  destination: ["db"],
  service: ["https"],
  enabled: true,
  action: "allow",
  owner: { kind: "group", id: "editors" },
  comment: "",
  ticketReference: "",
};
const zone = (id: string, prefixes: string[]): Zone => ({
  id,
  name: id,
  managedNsgId: "nsg-" + id,
  subnetId: "subnet-" + id,
  vnetId: "spoke1",
  environmentId: "prod",
  prefixes,
  settings: {
    egressPosture: id === "web" ? "strict" : "destination-enforced",
    extraPrefixes: [],
    inheritedDefaults: {
      inboundFromVirtualNetwork: false,
      outboundToVirtualNetwork: false,
      outboundToInternet: false,
    },
  },
});
function base(count = 1, src = ["10.1.1.0/24"], dst = ["10.1.3.0/24"]) {
  return ruleBaseSchema.parse({
    zones: [zone("web", src), zone("db", dst)],
    rules: Array.from({ length: count }, (_, i) => ({
      ...rule,
      id: String(i + 1),
    })),
    services: [
      {
        kind: "service",
        id: "https",
        name: "HTTPS",
        protocol: "tcp",
        ports: { from: 443, to: 443 },
      },
    ],
    addresses: [],
    serviceGroups: [],
  });
}
function errors(fn: () => unknown) {
  try {
    fn();
  } catch (error) {
    if (error instanceof TranslationValidationError)
      return error.findings.filter((f) => f.severity === "error");
    throw error;
  }
  throw new Error("Expected translation to reject the complete Rule base");
}
const ips = (count: number, octet = 1) =>
  Array.from(
    { length: count },
    (_, i) =>
      `10.${String(octet)}.${String(Math.floor(i / 256))}.${String(i % 256)}/32`,
  );

it("includes both directions and the fixed frame in the worked 1,807 warning and 2,007 breach and reports Rule costs and the largest contributors", () => {
  const model = base(1800);
  const result = translateWithDiagnostics(model, inventory);
  expect(result.limitsVersion).toBe(1);
  expect(result.usage.find((u) => u.managedNsgId === "nsg-db")).toMatchObject({
    rulesPerNsg: 1807,
  });
  expect(result.findings).toContainEqual(
    expect.objectContaining({
      code: "limit",
      severity: "warning",
      managedNsgId: "nsg-db",
      limit: "rulesPerNsg",
      count: 1807,
      maximum: 1994,
    }),
  );
  expect(result.ruleCosts[0]).toEqual({
    ruleId: "1",
    managedNsgCount: 2,
    nsgRuleCount: 2,
  });
  const over = base(2000);
  expect(errors(() => translate(over, inventory))).toContainEqual(
    expect.objectContaining({
      managedNsgId: "nsg-db",
      count: 2007,
      maximum: 1994,
      topRules: [
        { ruleId: "1", count: 1 },
        { ruleId: "2", count: 1 },
        { ruleId: "3", count: 1 },
      ],
    }),
  );
});

it("counts source and destination prefixes independently, including 6,106 source prefixes in the worked example", () => {
  const model = base(1, ips(6100));
  const breaches = errors(() => translate(model, inventory)).filter(
    (f) => f.managedNsgId === "nsg-db",
  );
  expect(breaches).toMatchObject([
    { limit: "sourcePrefixes", count: 6106, maximum: 6000 },
  ]);
  const frameOnly = translateWithDiagnostics(base(0), inventory);
  expect(
    frameOnly.usage.find((n) => n.managedNsgId === "nsg-db"),
  ).toMatchObject({
    rulesPerNsg: 7,
    sourcePrefixes: 6,
    destinationPrefixes: 9,
  });
});

it.each([
  [89, undefined],
  [90, "warning"],
  [100, "warning"],
  [101, "error"],
])("checks distinct ASGs across rules at %i", (count, severity) => {
  const ids = Array.from({ length: count }, (_, i) => "/Asg/" + String(i));
  const source = { any: false, prefixes: [], serviceTags: [], asgIds: ids };
  const dst = { any: true, prefixes: [], serviceTags: [] };
  const rows = [
    ...packRule(rule, "inbound", source, dst, [anyService]),
    ...packRule(rule, "outbound", dst, source, [anyService]),
  ];
  const result = measureNsg("nsg-db", rows, false);
  expect(result.usage.asgsPerNsg).toBe(count);
  expect(
    result.findings.find((f) => f.code === "limit" && f.limit === "asgsPerNsg")
      ?.severity,
  ).toBe(severity);
  expect(result.usage.sourcePrefixes).toBe(Math.ceil(count / 10));
});

it("uses real PE subnet presence on the public path, checks each packed rule independently and counts * ports and individual prefixes", () => {
  const model = base(1, ips(500), ips(500, 2));
  const pe = { ...inventory, privateEndpointSubnetIds: ["SUBNET-DB"] };
  const result = translateWithDiagnostics(model, pe);
  const limited = result.findings.filter(
    (f) => f.code === "limit" && f.limit === "privateEndpointProduct",
  );
  expect(limited).toHaveLength(3); // User rule and both intra-zone frame rows.
  const observed = model.zones.map((zone) => ({
    id: zone.subnetId,
    vnetId: zone.vnetId,
    prefixes: zone.prefixes,
    ...(zone.id === "db" && {
      privateEndpointIps: ["10.2.0.1"],
      region: "westeurope",
      privateEndpointNetworkPolicies: "Enabled" as const,
    }),
  }));
  expect(
    translateWithDiagnostics(model, { ...inventory, subnets: observed })
      .findings,
  ).toEqual(result.findings);
  expect(limited).toContainEqual(
    expect.objectContaining({
      ruleName: "nsgfw-r1-in-5a053af7",
      count: 250000,
      maximum: 250000,
      severity: "warning",
    }),
  );
  model.services.push({
    kind: "service",
    id: "alt",
    name: "alt",
    protocol: "tcp",
    ports: { from: 8443, to: 8443 },
  });
  model.rules[0]?.service.push("alt");
  expect(errors(() => translate(model, pe))).toMatchObject([
    {
      managedNsgId: "nsg-db",
      limit: "privateEndpointProduct",
      count: 500000,
      ruleName: "nsgfw-r1-in-5a053af7",
    },
  ]);
  const legacy = { ...inventory, outsideZonePrefixes: ["10.2.0.1/32"] };
  expect(errors(() => translate(model, legacy))).toContainEqual({
    code: "missingPrivateEndpointInventory",
    severity: "error",
    managedNsgId: "nsg-db",
    count: 500000,
    maximum: 250000,
    ruleName: "nsgfw-r1-in-5a053af7",
  });
  expect(
    translateWithDiagnostics(model, { ...legacy, privateEndpointSubnetIds: [] })
      .findings,
  ).toEqual([]);
  expect(
    translateWithDiagnostics(model, {
      ...legacy,
      subnets: observed.map((subnet) => ({
        ...subnet,
        privateEndpointIps: [],
      })),
    }).findings,
  ).toEqual([]);
});

it("counts a wildcard, a tag, a single host, and each normalized destination range as one product factor", () => {
  const dst = {
    any: false,
    prefixes: ["10.1.3.1", "10.1.3.2"],
    serviceTags: [],
  };
  for (const src of [
    { any: true, prefixes: [], serviceTags: [] },
    { any: false, prefixes: [], serviceTags: ["Internet"] },
    { any: false, prefixes: ["10.3.1.5"], serviceTags: [] },
  ]) {
    const service = (n: number) => ({
      kind: "service" as const,
      id: String(n),
      name: String(n),
      protocol: "tcp" as const,
      ports: { from: n, to: n },
    });
    const rows = packRule(rule, "inbound", src, dst, [
      service(80),
      service(81),
      service(443),
    ]);
    expect(
      measureNsg("nsg-db", rows, true).usage.maxPrivateEndpointProduct,
    ).toBe(4);
    expect(
      measureNsg(
        "nsg-db",
        packRule(rule, "inbound", src, dst, [anyService]),
        true,
      ).usage.maxPrivateEndpointProduct,
    ).toBe(2);
  }
});

it.each([
  ["nsgsPerRegion", 5000],
  ["asgsPerRegion", 3000],
  ["asgsPerIpConfiguration", 20],
  ["ipConfigurationsPerAsg", 4000],
] as const)("checks projected inventory usage for %s", (limit, maximum) => {
  const usage: ProjectedUsage = {
    managedNsgId: "NSG-DB",
    resourceId: "resource-1",
    limit,
    count: maximum,
  };
  const inventories = { ...inventory, projectedUsage: [usage] };
  expect(translateWithDiagnostics(base(0), inventories).findings).toMatchObject(
    [
      {
        managedNsgId: "nsg-db",
        severity: "warning",
        limit,
        count: maximum,
        resourceId: "resource-1",
      },
    ],
  );
  expect(
    errors(() =>
      translate(base(0), {
        ...inventory,
        projectedUsage: [{ ...usage, count: maximum + 1 }],
      }),
    ),
  ).toMatchObject([
    { managedNsgId: "nsg-db", limit, count: maximum + 1, maximum },
  ]);
});

it("uses only the previous Version of the matching Managed NSG and direction and accepts its own output", () => {
  const model = base(1);
  const [web, db] = translate(model, inventory);
  if (!web || !db) throw new Error("Missing fixture NSG");
  const previous = [
    {
      managedNsgId: "NSG-WEB",
      inbound: web.inbound,
      outbound: web.outbound.map((r) => ({ ...r, priority: 555 })),
    },
    {
      managedNsgId: db.managedNsgId,
      inbound: db.inbound.map((r) => ({ ...r, priority: 2222 })),
      outbound: db.outbound,
    },
  ];
  const result = translate(model, inventory, previous);
  expect(
    result[0]?.outbound.find((r) => r.origin.kind === "rule")?.priority,
  ).toBe(555);
  expect(
    result[1]?.inbound.find((r) => r.origin.kind === "rule")?.priority,
  ).toBe(2222);
  expect(translate(model, inventory, result)).toEqual(result);
});

it("keeps distinct Rule IDs distinct in ARM across replacement, deletion and simultaneous placement", () => {
  const model = base(0);
  const empty = translate(model, inventory);
  let previous = empty;
  const names = new Map<string, string>();
  const ids = ["PolicyA", "policya", "_policy_a", "policyA", "policy_a"];
  for (const id of ids) {
    model.rules = [{ ...rule, id }];
    previous = translate(model, inventory, previous);
    const row = previous[1]?.inbound.find((r) => r.origin.kind === "rule");
    assert.isDefined(row);
    expect(row.origin).toEqual({ kind: "rule", ruleId: id });
    names.set(id, row.name.toLowerCase());
  }
  expect(new Set(names.values()).size).toBe(ids.length);
  model.rules = [];
  const deleted = translate(model, inventory, previous);
  expect(deleted).toEqual(empty);
  model.rules = ids.map((id) => ({ ...rule, id }));
  const db = translate(model, inventory, deleted)[1];
  assert.isDefined(db);
  for (const row of db.inbound)
    if (row.origin.kind === "rule")
      expect(row.name.toLowerCase()).toBe(names.get(row.origin.ruleId));
});

it("keeps lowercase IDs literal and reports names that Azure cannot store", () => {
  const model = base(1);
  model.rules = [{ ...rule, id: "x".repeat(60) }]; // 80 characters outbound, 79 inbound
  expect(translate(model, inventory)[0]?.outbound[0]?.name.length).toBe(80);
  model.rules = [
    { ...rule, id: "x".repeat(61) },
    { ...rule, id: "not/a/name" },
  ];
  expect(errors(() => translate(model, inventory))).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        managedNsgId: "nsg-web",
        limit: "ruleNameLength",
        count: 81,
        maximum: 80,
      }),
      expect.objectContaining({
        managedNsgId: "nsg-db",
        code: "invalidName",
        ruleId: "not/a/name",
      }),
    ]),
  );
});

it("allows the exact custom-rule quota and rejects one rule more", () => {
  const model = base(1987);
  expect(
    translateWithDiagnostics(model, inventory).usage.find(
      (u) => u.managedNsgId === "nsg-db",
    )?.rulesPerNsg,
  ).toBe(1994);
  model.rules.push({ ...rule, id: "one-more" });
  expect(errors(() => translate(model, inventory))).toMatchObject([
    { managedNsgId: "nsg-db", limit: "rulesPerNsg", count: 1995 },
  ]);
});

it.each([
  [499, 501, 249999, "warning"],
  [500, 500, 250000, "warning"],
  [53, 4717, 250001, "error"],
] as const)(
  "checks the product boundary for %i sources and %i destinations",
  (src, dst, count, severity) => {
    const side = (prefixes: string[]) => ({
      any: false,
      prefixes,
      serviceTags: [],
    });
    const rows = packRule(rule, "inbound", side(ips(src)), side(ips(dst, 2)), [
      anyService,
    ]);
    expect(measureNsg("nsg-db", rows, true).findings).toMatchObject([
      { limit: "privateEndpointProduct", count, severity },
    ]);
  },
);
