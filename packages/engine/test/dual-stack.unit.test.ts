import { anyAddress, ruleBaseSchema } from "@nsgfw/model";
import { expect, it } from "vitest";
import {
  armSecurityRules,
  createTranslationSnapshot,
  evaluateFlow,
  resolveCoverage,
  ruleWarnings,
  translateIncremental,
  translateWithDiagnostics,
  type NsgRule,
} from "../src/index.js";
import { compact, present, rule, zone } from "./preview-fixture.js";

const servers = ["10.3.1.4", "fd00:3:0:1::4"] as const;
const clients = ["10.3.2.0/24", "fd00:3:0:2::/64"] as const;

// Example 16's estate, using ordinary host and CIDR objects for the two
// addresses of vm-dual1. The ASG-specific partitions have their own fixture.
function estate() {
  const dual = zone("dual", "10.3.1.0/24", "spoke3");
  dual.prefixes.push("fd00:3:0:1::/64");
  const dual2 = zone("dual2", clients[0], "spoke3");
  dual2.prefixes.push(clients[1]);
  return ruleBaseSchema.parse({
    zones: [dual, dual2],
    addresses: [
      { kind: "ip", id: "v4", name: "server v4", address: servers[0] },
      {
        kind: "cidr",
        id: "v6",
        name: "server v6",
        prefix: servers[1] + "/128",
      },
      {
        kind: "addressGroup",
        id: "servers",
        name: "servers",
        members: ["v4", "v6"],
      },
    ],
    services: [
      {
        kind: "service",
        id: "https",
        name: "https",
        protocol: "tcp",
        ports: { from: 443, to: 443 },
      },
      {
        kind: "service",
        id: "ssh",
        name: "ssh",
        protocol: "tcp",
        ports: { from: 22, to: 22 },
      },
    ],
    serviceGroups: [],
    rules: [
      rule("1", anyAddress.id, "servers", "https"),
      rule("2", "servers", "dual2", "ssh"),
    ],
  });
}

const userRows = (rows: readonly NsgRule[]) =>
  rows.filter((r) => r.origin.kind === "rule");

it("example 16: pairs any with each family, skips cross-family pairs and elides both internal allows", () => {
  const base = estate();
  const { nsgs } = translateWithDiagnostics(base, compact);
  const dual = present(nsgs[0]),
    dual2 = present(nsgs[1]);
  expect(userRows(dual.inbound).map((r) => [r.source, r.destination])).toEqual([
    [["*"], [servers[0]]],
    [["*"], [servers[1] + "/128"]],
  ]);
  expect(userRows(dual2.inbound).map((r) => [r.source, r.destination])).toEqual(
    [
      [[servers[0]], [clients[0]]],
      [[servers[1] + "/128"], [clients[1]]],
    ],
  );
  for (const nsg of nsgs) {
    expect(userRows(nsg.outbound)).toEqual([]);
    expect(
      nsg.outbound.find((r) => r.name === "nsgfw-egress-internal-v6"),
    ).toMatchObject({
      priority: 4095,
      destination: ["fc00::/7"],
    });
  }
  for (const [source, destination, port, verdict] of [
    ["10.3.1.4", "10.3.2.5", 22, "allow"],
    ["fd00:3:0:1::4", "fd00:3:0:2::5", 22, "allow"],
    ["fd00:3:0:1::5", "fd00:3:0:2::5", 22, "deny"],
    ["fd00:3:0:1::4", "fd00:3:0:2::5", 443, "deny"],
  ] as const) {
    const decision = evaluateFlow(
      nsgs,
      {
        source: { address: source, managedNsgId: dual.managedNsgId },
        destination: { address: destination, managedNsgId: dual2.managedNsgId },
        protocol: "tcp",
        port,
      },
      { scopes: base.zones },
    );
    expect(decision.verdict).toBe(verdict);
  }
});

it("adds IPv6 siblings to a stored IPv4 Version without renaming or renumbering its Rule rows", () => {
  const dual = estate();
  const [source, destination] = dual.zones;
  present(source).settings.egressPosture = "strict";
  dual.rules.push(rule("3", "dual2", anyAddress.id, "https"));
  const ipv4 = ruleBaseSchema.parse({
    ...dual,
    zones: dual.zones.map((z) => ({ ...z, prefixes: z.prefixes.slice(0, 1) })),
    addresses: dual.addresses
      .filter((a) => a.id !== "v6")
      .map((a) => (a.kind === "addressGroup" ? { ...a, members: ["v4"] } : a)),
  });
  const stored = [
    {
      managedNsgId: present(destination).managedNsgId,
      inbound: [{ name: "nsgfw-r2-in-5a053af7", priority: 978 }],
      outbound: [],
    },
  ];
  const prior = createTranslationSnapshot(ipv4, compact, stored);
  // Versions predating the incremental placement index store the rows and usage.
  const legacy = {
    base: ipv4,
    inventory: compact,
    nsgs: prior.nsgs,
    usage: prior.usage,
  };
  const { snapshot } = translateIncremental(legacy, dual, compact);
  const full = translateWithDiagnostics(dual, compact, prior.nsgs);
  expect(snapshot.nsgs).toEqual(full.nsgs);
  expect(snapshot.usage).toEqual(full.usage);
  for (const old of prior.nsgs) {
    const next = present(full.nsgs.find((n) => n.zoneId === old.zoneId));
    for (const direction of ["inbound", "outbound"] as const)
      for (const row of userRows(old[direction]))
        expect(next[direction].find((r) => r.name === row.name)).toEqual(row);
  }
  const dual2 = present(full.nsgs.find((n) => n.zoneId === "dual2"));
  expect(
    dual2.inbound.find((r) => r.name === stored[0]?.inbound[0]?.name)?.priority,
  ).toBe(978);
  expect(
    userRows(dual2.outbound).map((r) => [r.source, r.destination]),
  ).toEqual([
    [[clients[0]], ["*"]],
    [[clients[1]], ["*"]],
  ]);
  const reordered = structuredClone(dual);
  for (const z of reordered.zones) z.prefixes.reverse();
  for (const a of reordered.addresses)
    if (a.kind === "addressGroup") a.members.reverse();
  expect(
    translateIncremental(snapshot, reordered, compact).snapshot.nsgs,
  ).toEqual(snapshot.nsgs);
  expect(
    translateWithDiagnostics(reordered, compact, snapshot.nsgs).nsgs,
  ).toEqual(snapshot.nsgs);
});

it("keeps IPv4-compatible and IPv4-mapped IPv6 selectors distinct from each other and IPv4", () => {
  const base = estate();
  const dual = present(base.zones[0]);
  dual.settings.extraPrefixes.push("::192.0.2.0/120", "::ffff:192.0.2.0/120");
  base.addresses.push({
    kind: "cidr",
    id: "compatible",
    name: "Compatible",
    prefix: "::192.0.2.0/120",
  });
  base.rules = [rule("only-compatible", anyAddress.id, "compatible", "https")];
  const valid = ruleBaseSchema.parse(base);
  const { nsgs } = translateWithDiagnostics(valid, compact);
  expect(userRows(present(nsgs[0]).inbound)).toMatchObject([
    { destination: ["::c000:200/120"] },
  ]);
  const decide = (source: string, destination: string) =>
    evaluateFlow(
      nsgs,
      {
        source: { address: source },
        destination: { address: destination, managedNsgId: dual.managedNsgId },
        protocol: "tcp",
        port: 443,
      },
      { scopes: valid.zones },
    ).verdict;
  expect(decide("2001:db8::1", "::192.0.2.1")).toBe("allow");
  expect(decide("2001:db8::1", "::ffff:192.0.2.1")).toBe("deny");
  expect(decide("198.51.100.1", "192.0.2.1")).toBe("deny");
  expect(() => decide("198.51.100.1", "::192.0.2.1")).toThrow("same IP family");
});

it("example 4: an IPv6 Extra prefix places its bound CIDR and extends just the IPv6 Intra-zone default", () => {
  const base = estate();
  const extra = "fd00:3:0:abcd::/64";
  base.addresses.push({
    kind: "cidr",
    name: "pod range",
    id: "pods",
    prefix: extra,
    vnetBinding: ["spoke3"],
  });
  base.rules = [
    { ...rule("pods-rule", "pods", "dual", "ssh"), action: "deny" },
  ];
  const before = createTranslationSnapshot(ruleBaseSchema.parse(base), compact);
  expect(resolveCoverage(base, compact).coveredZoneIds(["pods"])).toEqual([]);
  present(base.zones[0]).settings.extraPrefixes.push(extra);
  const after = ruleBaseSchema.parse(base);
  expect(resolveCoverage(after, compact).coveredZoneIds(["pods"])).toEqual([
    "dual",
  ]);
  const full = translateWithDiagnostics(after, compact, before.nsgs);
  expect(translateIncremental(before, after, compact).snapshot.nsgs).toEqual(
    full.nsgs,
  );
  const inbound = present(full.nsgs[0]).inbound;
  const subnets = ["fd00:3:0:1::/64", extra];
  expect(userRows(inbound)).toMatchObject([
    { source: [extra], destination: subnets, access: "deny" },
  ]);
  expect(inbound.find((r) => r.name === "nsgfw-intrazone-in-v6")).toMatchObject(
    { source: subnets, destination: subnets, priority: 4081 },
  );
  expect(
    inbound.find((r) => r.name === "nsgfw-intrazone-in-v4")?.destination,
  ).toEqual(["10.3.1.0/24"]);
  const payload = armSecurityRules(present(full.nsgs[0]));
  expect(
    payload.find((r) => r.name === "nsgfw-intrazone-in-v6")?.properties,
  ).toMatchObject({
    sourceAddressPrefixes: subnets,
    destinationAddressPrefixes: subnets,
  });
});

it("emits ICMP and warns only for explicit ICMP Services placed on a dual-stack subnet", () => {
  const base = estate();
  base.services.push({
    id: "icmp",
    name: "Ping",
    kind: "service",
    protocol: "icmp",
  });
  base.serviceGroups.push({
    id: "pings",
    name: "Pings",
    kind: "serviceGroup",
    members: ["icmp"],
  });
  base.rules = [
    rule("ping", anyAddress.id, "dual2", "pings"),
    rule("all", anyAddress.id, "dual2"),
  ];
  const check = (prefixes: readonly string[]) => {
    const subnets = base.zones.map((z) => ({
      id: z.subnetId,
      vnetId: z.vnetId,
      prefixes: z.id === "dual2" ? prefixes : z.prefixes,
    }));
    const valid = ruleBaseSchema.parse(base);
    const result = translateWithDiagnostics(valid, { ...compact, subnets });
    return {
      warnings: ruleWarnings(valid, result.ruleCosts).filter(
        (w) => w.code === "icmpOnDualStack",
      ),
      rows: present(result.nsgs[1])
        .inbound.filter((r) => r.protocol === "Icmp")
        .map((r) => r.destination),
    };
  };
  expect(check(clients)).toEqual({
    warnings: [
      {
        code: "icmpOnDualStack",
        severity: "warning",
        params: { ruleId: "ping" },
      },
    ],
    rows: clients.map((p) => [p]),
  });
  expect(check([clients[0]])).toEqual({ warnings: [], rows: [[clients[0]]] });
});
