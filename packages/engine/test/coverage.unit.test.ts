import {
  anyAddress,
  anyService,
  ruleBaseSchema,
  type RuleBase,
  type Zone,
} from "@nsgfw/model";
import { expect, it } from "vitest";
import {
  translate,
  resolveCoverage,
  type PlacementInventory,
  type ManagedNsg,
} from "../src/index.js";

const inventory = {
  applicationGatewayV2SubnetIds: [],
  outsideZonePrefixes: [],
  vnets: [
    {
      id: "SPOKE1",
      addressSpaces: ["10.1.0.0/16"],
      peerings: [
        {
          remoteVnetId: "hub",
          connected: true,
          allowVirtualNetworkAccess: true,
          coversWholeVnet: true,
        },
      ],
    },
    { id: "lab", addressSpaces: ["10.1.0.0/16"], peerings: [] },
    {
      id: "hub",
      addressSpaces: ["10.0.0.0/16"],
      peerings: [
        {
          remoteVnetId: "spoke1",
          connected: true,
          allowVirtualNetworkAccess: true,
          coversWholeVnet: true,
        },
      ],
    },
  ],
  subnets: [
    { id: "web-subnet", vnetId: "spoke1", prefixes: ["10.1.1.0/24"] },
    { id: "app-subnet", vnetId: "spoke1", prefixes: ["10.1.2.0/24"] },
    { id: "labapp-subnet", vnetId: "lab", prefixes: ["10.1.2.0/24"] },
    { id: "gateway-subnet", vnetId: "hub", prefixes: ["10.0.1.0/24"] },
    { id: "mgmt", vnetId: "hub", prefixes: ["10.0.9.0/24", "10.0.10.0/24"] },
  ],
} satisfies PlacementInventory;

function zone(id: string, vnetId: string): Zone {
  return {
    id,
    name: id,
    subnetId: id + "-SUBNET",
    vnetId,
    environmentId: "env",
    managedNsgId: "nsg-" + id,
    // Pinned subnet facts supersede the original #51 prefix.
    prefixes: ["192.0.2.0/24"],
    settings: {
      extraPrefixes: [],
      egressPosture: "strict",
      inheritedDefaults: {
        inboundFromVirtualNetwork: false,
        outboundToVirtualNetwork: false,
        outboundToInternet: false,
      },
    },
  };
}

function estate(
  source: string[],
  destination: string[],
  service: string[] = [anyService.id],
): RuleBase {
  return ruleBaseSchema.parse({
    zones: [
      zone("web", "spoke1"),
      zone("app", "spoke1"),
      zone("labapp", "lab"),
      zone("gateway", "hub"),
    ],
    rules: [
      {
        id: "1",
        name: "Example",
        enabled: true,
        source,
        destination,
        service,
        action: "allow",
        comment: "",
        ticketReference: "",
        owner: { kind: "group", id: "ops" },
      },
    ],
    addresses: [
      { id: "range", kind: "cidr", prefix: "10.1.0.0/16" },
      { id: "host", kind: "ip", address: "10.1.2.5" },
      {
        id: "bound",
        kind: "ip",
        address: "10.1.2.5",
        vnetBinding: ["SPOKE1", "hub"],
      },
      { id: "pods", kind: "cidr", prefix: "10.244.0.0/16" },
      { id: "spoke", kind: "vnet", vnetId: "spoke1" },
      { id: "management", kind: "subnet", subnetId: "MGMT" },
      { id: "internet", kind: "serviceTag", tag: "Internet" },
      { id: "front", kind: "serviceTag", tag: "AzureFrontDoor.Backend" },
      {
        id: "mixed",
        kind: "addressGroup",
        members: ["bound", "app", "front", "management", "internet"],
      },
      {
        id: "nested",
        kind: "addressGroup",
        members: ["mixed", "web", "bound", "mixed"],
      },
      { id: "empty", kind: "addressGroup", members: [] },
    ].map((a) => ({ ...a, name: a.id })),
    services: [
      { id: "ssh", protocol: "tcp", ports: { from: 22, to: 22 } },
      { id: "dns", protocol: "udp", ports: { from: 53, to: 53 } },
    ].map((s) => ({ ...s, kind: "service", name: s.id })),
    serviceGroups: [
      { id: "pair", members: ["ssh", "dns", "dns"] },
      { id: "any-group", members: ["ssh", anyService.id] },
      { id: "empty-group", members: [] },
    ].map((s) => ({ ...s, kind: "serviceGroup", name: s.id })),
  });
}

function rows(result: ManagedNsg[], direction: "inbound" | "outbound") {
  return result.flatMap((nsg) =>
    nsg[direction]
      .filter((r) => r.origin.kind === "rule")
      .map((r) => ({
        zone: nsg.zoneId,
        source: r.source,
        destination: r.destination,
        protocol: r.protocol,
      })),
  );
}

it.each([
  ["range", ["web", "app", "labapp"], "10.1.0.0/16"],
  ["host", ["app", "labapp"], "10.1.2.5"],
  ["bound", ["app"], "10.1.2.5"],
  ["spoke", ["web", "app"], "10.1.0.0/16"],
  [anyAddress.id, ["web", "app", "labapp", "gateway"], "*"],
] as const)(
  "examples 1 and 4: %s places by membership and keeps its full value",
  (selector, zones, value) => {
    const result = translate(estate([selector], ["gateway"]), inventory);
    expect(rows(result, "outbound")).toEqual(
      zones.map((zone) => ({
        zone,
        source: [value],
        destination: ["10.0.1.0/24"],
        protocol: "*",
      })),
    );
    expect(rows(result, "inbound")).toEqual([
      {
        zone: "gateway",
        source: [value],
        destination: ["10.0.1.0/24"],
        protocol: "*",
      },
    ]);
  },
);

it("example 4: shared Extra prefixes cover both Zones and expand a Zone on the far side", () => {
  const base = estate(["pods"], ["app"]);
  expect(rows(translate(base, inventory), "outbound")).toEqual([]);
  for (const z of base.zones.filter((z) => z.id === "web" || z.id === "app"))
    z.settings.extraPrefixes.push("10.244.0.0/16");
  const result = translate(base, inventory);
  expect(rows(result, "outbound").map((r) => r.zone)).toEqual(["web", "app"]);
  expect(rows(result, "inbound")).toEqual([
    {
      zone: "app",
      source: ["10.244.0.0/16"],
      destination: ["10.1.2.0/24", "10.244.0.0/16"],
      protocol: "*",
    },
  ]);
  expect(result[1]?.inbound.find((r) => r.priority === 4080)?.source).toEqual([
    "10.1.2.0/24",
    "10.244.0.0/16",
  ]);
});

it("examples 2 and 3: nested mixed selectors prune locally, retain the far side and isolate each tag", () => {
  const base = estate(
    ["nested", "mixed", "bound"],
    ["gateway"],
    ["pair", "ssh"],
  );
  const result = translate(base, inventory);
  const outbound = rows(result, "outbound");
  for (const [zone, source] of [
    ["web", "10.1.1.0/24"],
    ["app", "10.1.2.0/24"],
  ]) {
    expect(
      outbound
        .filter((r) => r.zone === zone)
        .map((r) => [r.protocol, r.source])
        .sort(),
    ).toEqual([
      ["Tcp", [source]],
      ["Udp", [source]],
    ]);
  }
  expect(outbound).toHaveLength(4);
  const inbound = rows(result, "inbound");
  for (const protocol of ["Tcp", "Udp"]) {
    expect(
      inbound.filter((r) => r.protocol === protocol).map((r) => r.source),
    ).toEqual([
      ["10.0.9.0/24", "10.0.10.0/24", "10.1.1.0/24", "10.1.2.0/24"],
      ["AzureFrontDoor.Backend"],
      ["Internet"],
    ]);
  }
  base.addresses.reverse();
  for (const rule of base.rules) rule.source.reverse();
  for (const a of base.addresses)
    if (a.kind === "addressGroup") a.members.reverse();
  expect(
    translate(base, { ...inventory, subnets: inventory.subnets.toReversed() }),
  ).toEqual(result);
});

it("tags and unmanaged subnets cover no Zone even when the subnet repeats an onboarded prefix", () => {
  const base = estate(["front", "management"], ["gateway"]);
  const facts = {
    ...inventory,
    subnets: inventory.subnets.map((s) =>
      s.id === "mgmt" ? { ...s, prefixes: ["10.1.1.0/24"] } : s,
    ),
  };
  const result = translate(base, facts);
  expect(rows(result, "outbound")).toEqual([]);
  expect(rows(result, "inbound").map((r) => r.source)).toEqual([
    ["10.1.1.0/24"],
    ["AzureFrontDoor.Backend"],
  ]);
});

it("emits no placements for an empty expansion and applies any from inside a Service group", () => {
  for (const [source, destination, services] of [
    [["empty"], ["app"], ["pair"]],
    [["app"], ["empty"], ["pair"]],
    [["app"], ["web"], ["empty-group"]],
    [["front"], ["internet"], ["pair"]],
  ] satisfies [string[], string[], string[]][]) {
    const result = translate(estate(source, destination, services), inventory);
    expect([...rows(result, "outbound"), ...rows(result, "inbound")]).toEqual(
      [],
    );
  }
  const result = translate(
    estate([anyAddress.id, "front"], ["web"], ["any-group", "pair"]),
    inventory,
  );
  expect(rows(result, "inbound")).toEqual([
    { zone: "web", source: ["*"], destination: ["10.1.1.0/24"], protocol: "*" },
  ]);
});

it("uses the pinned subnet prefixes for Coverage and resolves only enabled selections", () => {
  const base = estate(["host"], ["gateway"]);
  const facts = {
    ...inventory,
    subnets: inventory.subnets.map((s) =>
      s.id === "app-subnet" ? { ...s, prefixes: ["10.1.6.0/24"] } : s,
    ),
  };
  expect(rows(translate(base, facts), "outbound").map((r) => r.zone)).toEqual([
    "labapp",
  ]);
  const missing = estate(["spoke"], ["web"]);
  expect(() => translate(missing, { ...inventory, vnets: [] })).toThrow(
    /Missing inventory VNet/,
  );
  for (const rule of missing.rules) rule.enabled = false;
  expect(
    rows(translate(missing, { ...inventory, vnets: [] }), "inbound"),
  ).toEqual([]);
});

it("keeps symbolic and uncovered destinations outbound on a destination-enforced Zone", () => {
  const base = estate(["web"], ["front", "internet", "management", "bound"]);
  for (const zone of base.zones)
    zone.settings.egressPosture = "destination-enforced";
  // The host exists in app and labapp, but this binding puts the deny on neither NSG.
  for (const address of base.addresses)
    if (address.id === "bound" && address.kind === "ip")
      address.vnetBinding = ["hub"];
  for (const rule of base.rules) rule.action = "deny";
  const result = translate(base, inventory);
  expect(rows(result, "inbound")).toEqual([]);
  expect(rows(result, "outbound").map((r) => r.destination)).toEqual([
    ["10.0.9.0/24", "10.0.10.0/24", "10.1.2.5"],
    ["AzureFrontDoor.Backend"],
    ["Internet"],
  ]);
  for (const rule of base.rules) rule.destination = ["bound"];
  expect(
    rows(translate(base, inventory), "outbound").map((r) => r.destination),
  ).toEqual([["10.1.2.5"]]);
  const symbolic = estate(["web"], [anyAddress.id]);
  for (const zone of symbolic.zones)
    zone.settings.egressPosture = "destination-enforced";
  expect(
    rows(translate(symbolic, inventory), "outbound").map((r) => r.destination),
  ).toEqual([["*"]]);
});

it("retains the outbound deny when an unmanaged subnet reuses a Zone prefix", () => {
  const base = estate(["web"], ["app", "labapp"]);
  for (const rule of base.rules) rule.action = "deny";
  for (const zone of base.zones)
    zone.settings.egressPosture = "destination-enforced";
  expect(rows(translate(base, inventory), "outbound")).toEqual([]);
  const subnets = [
    ...inventory.subnets,
    { id: "clients", vnetId: "lab", prefixes: ["10.1.2.0/24"] },
  ];
  expect(rows(translate(base, { ...inventory, subnets }), "outbound")).toEqual([
    {
      zone: "web",
      source: ["10.1.1.0/24"],
      destination: ["10.1.2.0/24"],
      protocol: "*",
    },
  ]);
});

it("keeps the source deny when an overlapping Zone is outside the destination binding", () => {
  const base = estate(["labapp"], ["bound"]);
  for (const rule of base.rules) rule.action = "deny";
  for (const zone of base.zones)
    zone.settings.egressPosture = "destination-enforced";
  const result = translate(base, inventory);
  const denied = (direction: "inbound" | "outbound") =>
    result.flatMap((nsg) =>
      nsg[direction]
        .filter((row) => row.origin.kind === "rule" && row.access === "deny")
        .map((row) => ({ zone: nsg.zoneId, destination: row.destination })),
    );
  expect(denied("inbound")).toEqual([
    { zone: "app", destination: ["10.1.2.5"] },
  ]);
  expect(denied("outbound")).toEqual([
    { zone: "labapp", destination: ["10.1.2.5"] },
  ]);
});

it("fails closed for a missing selected subnet or a partial Zone inventory", () => {
  const base = estate(["management"], ["app"]);
  expect(() =>
    translate(base, {
      ...inventory,
      subnets: inventory.subnets.filter((s) => s.id !== "mgmt"),
    }),
  ).toThrow(/Missing inventory subnet/);
  expect(() => translate(base, { ...inventory, subnets: [] })).toThrow(
    /Missing Zone subnet/,
  );
});

it("reports selector Coverage independently of the Rule's Service and Egress posture", () => {
  const base = estate(["nested"], ["gateway"], ["empty-group"]);
  const coverage = resolveCoverage(base, inventory);
  expect(coverage.coveredZoneIds(["nested", "range"])).toEqual([
    "web",
    "app",
    "labapp",
  ]);
  expect(coverage.coveredZoneIds(["management", "front", "empty"])).toEqual([]);
  expect(coverage.coveredZoneIds(["spoke"])).toEqual(["web", "app"]);
  expect(rows(translate(base, inventory), "inbound")).toEqual([]);
});
