import {
  anyAddress,
  ruleBaseSchema,
  type Rule,
  type Zone,
  type RuleBase,
} from "@nsgfw/model";
import { describe, expect, it } from "vitest";
import {
  importNsgs,
  translate,
  type LegacyRule,
  type ZoneImport,
  type ImportOptions,
} from "../src/index.js";
import { firstMatch } from "./first-match.js";
import { compareImport, type ReviewedImport } from "../src/import/snapshot.js";
import type { ManagedNsg } from "../src/types.js";

const inventory = {
  outsideZonePrefixes: ["10.1.4.0/24"],
  applicationGatewayV2SubnetIds: [],
};
const owner = { kind: "group", id: "ops" } as const;
const opts = {
  owner,
  ruleIds: Array.from({ length: 20 }, (_, i) => String(100 + i)),
  objectIds: Array.from({ length: 30 }, (_, i) => String(1000 + i)),
};
const off = {
  inboundFromVirtualNetwork: false,
  outboundToVirtualNetwork: false,
  outboundToInternet: false,
};
function zone(id: string, octet: number, vnetId = "spoke1"): Zone {
  return {
    id,
    name: id,
    vnetId,
    subnetId: id + "-subnet",
    environmentId: "prod",
    managedNsgId: "nsg-" + id,
    prefixes: [`10.1.${String(octet)}.0/24`],
    settings: {
      egressPosture: "destination-enforced",
      extraPrefixes: [],
      inheritedDefaults: { ...off },
    },
  };
}
function rule(
  id: string,
  action: Rule["action"],
  src: string,
  dst: string,
  svc: string,
): Rule {
  return {
    id,
    name: id,
    action,
    source: [src],
    destination: [dst],
    service: [svc],
    enabled: true,
    owner,
    comment: "",
    ticketReference: "",
  };
}
function service(id: string, from: number, to = from) {
  return {
    id,
    name: id,
    kind: "service",
    protocol: "tcp",
    ports: { from, to },
  };
}
function estate() {
  const any = anyAddress.id;
  return ruleBaseSchema.parse({
    zones: [zone("web", 1), zone("db", 3), zone("billing", 4)],
    addresses: [
      { kind: "cidr", id: "net-10", name: "net-10", prefix: "10.0.0.0/8" },
      { kind: "cidr", id: "spoke1", name: "spoke1", prefix: "10.1.0.0/16" },
    ],
    services: [
      service("telnet", 23),
      service("https", 443),
      service("sql", 1433),
    ],
    serviceGroups: [],
    rules: [
      rule("1", "deny", any, "net-10", "telnet"),
      rule("2", "allow", "web", any, "https"),
      rule("3", "allow", "spoke1", "db", "sql"),
    ],
  });
}
function legacy(
  name: string,
  direction: LegacyRule["direction"],
  priority: number,
  access: Rule["action"],
  source: string,
  destination: string,
  port?: number,
): LegacyRule {
  return {
    id: "legacy/" + name,
    name,
    priority,
    direction,
    access,
    source: [source],
    destination: [destination],
    protocol: port === undefined ? "*" : "Tcp",
    sourcePorts: "*",
    destinationPorts: port === undefined ? "*" : { from: port, to: port },
  };
}
it("compares a Managed ASG selector with its candidate members during Import Review", () => {
  const base = estate();
  const memberIp = "10.1.1.10";
  const observedIp = "10.1.1.11";
  const asgId =
    "/subscriptions/sub/resourceGroups/rg/providers/Microsoft.Network/applicationSecurityGroups/web";
  base.addresses.push({
    kind: "managedAsg",
    id: "web-servers",
    name: "Web servers",
    workloads: [
      {
        kind: "nic",
        id: "web-nic",
        name: "web-nic",
        environmentId: "prod",
        vnetId: "spoke1",
        managedAsgId: asgId,
        addresses: [{ subnetId: "web-subnet", address: memberIp }],
      },
    ],
  });
  const entry: ReviewedImport = {
    zoneId: "billing",
    nsgId: "nsg-billing",
    disposition: "adopt",
    mode: "import",
    preserveBehaviour: true,
    provenance: [],
    notes: [],
    acknowledgments: [],
    snapshot: {
      id: "nsg-billing",
      name: "Billing",
      nicIds: [],
      subnetIds: ["billing-subnet"],
      rules: [
        {
          id: "previous",
          name: "previous",
          properties: {
            direction: "Inbound",
            access: "Deny",
            protocol: "Tcp",
            priority: 100,
            sourcePortRange: "*",
            destinationPortRange: "443",
            sourceAddressPrefix: memberIp,
            destinationAddressPrefix: "*",
          },
        },
      ],
    },
  };
  const target: ManagedNsg = {
    zoneId: "billing",
    managedNsgId: entry.nsgId,
    outbound: [],
    inbound: [
      {
        name: "translated",
        description: "",
        priority: 100,
        access: "deny",
        origin: { kind: "rule", ruleId: "1" },
        protocol: "Tcp",
        sourcePorts: "*",
        destinationPorts: { from: 443, to: 443 },
        sourcePartition: ["asg", 0],
        source: [asgId],
        destinationPartition: ["any"],
        destination: ["*"],
      },
    ],
  };
  expect(compareImport(entry, target, base, inventory)).toEqual([]);

  // The deployed policy still matches the member seen with the imported NSG.
  entry.snapshot.asgMembers = { [asgId.toLowerCase()]: [observedIp] };
  const [legacyRow] = entry.snapshot.rules;
  if (!legacyRow) throw new Error("Missing observed rule");
  legacyRow.properties.sourceApplicationSecurityGroups = [{ id: asgId }];
  delete legacyRow.properties.sourceAddressPrefix;
  const changes = compareImport(entry, target, base, inventory);
  expect(changes).toHaveLength(2);
  expect(changes.find((c) => c.access === "deny")?.witness.source).toBe(
    memberIp,
  );
  expect(changes.find((c) => c.access === "allow")?.witness.source).toBe(
    observedIp,
  );
});

const billing = [
  legacy("allow-web-https", "inbound", 100, "allow", "10.1.1.0/24", "*", 443),
  legacy("deny-spoke1-https", "inbound", 200, "deny", "10.1.0.0/16", "*", 443),
  legacy(
    "allow-onprem-rdp",
    "inbound",
    300,
    "allow",
    "192.168.10.0/24",
    "*",
    3389,
  ),
  legacy("billing-to-db", "outbound", 100, "allow", "*", "10.1.3.0/24", 1433),
  legacy("deny-internet", "outbound", 110, "deny", "*", "Internet"),
] satisfies [LegacyRule, LegacyRule, LegacyRule, LegacyRule, LegacyRule];
function proposal(
  base: RuleBase,
  rows: LegacyRule[],
  options: ImportOptions = opts,
) {
  return importNsgs(
    base,
    inventory,
    [{ zoneId: "billing", nsg: { id: "old-billing", rules: rows } }],
    options,
  );
}
// The test oracle reads the original NSG snapshot in Azure priority order.
// Default NSG rows are fixture data, independent of Import's proposed flags.
function legacyRows(rows: LegacyRule[], direction: LegacyRule["direction"]) {
  return [
    ...rows,
    legacy(
      "vnet",
      direction,
      65000,
      "allow",
      "VirtualNetwork",
      "VirtualNetwork",
    ),
    direction === "inbound"
      ? legacy("lb", direction, 65001, "allow", "AzureLoadBalancer", "*")
      : legacy("internet", direction, 65001, "allow", "*", "Internet"),
    legacy("default-deny", direction, 65500, "deny", "*", "*"),
  ]
    .filter((r) => r.direction === direction)
    .sort((a, b) => a.priority - b.priority);
}
function compare(
  base: RuleBase,
  rows: LegacyRule[],
  direction: LegacyRule["direction"],
  source: string,
  destination: string,
  port: number,
) {
  const packet = { source, destination, port };
  const before = firstMatch(legacyRows(rows, direction), packet);
  const nsg = translate(base, inventory).find((n) => n.zoneId === "billing");
  if (!nsg) throw new Error("Missing billing NSG");
  const after = firstMatch(
    nsg[direction].toSorted((a, b) => a.priority - b.priority),
    packet,
  );
  if (!before || !after) throw new Error("Missing fixture verdict");
  return [before.access, after.access];
}

describe("Import worked example 15", () => {
  it("interleaves by overlap, keeping the legacy exception and placing unconstrained Rules last", () => {
    const input = estate();
    const snapshot = structuredClone(input);
    const result = proposal(input, billing.toReversed());
    expect(input).toEqual(snapshot);
    const base = ruleBaseSchema.parse(result.ruleBase);
    expect(base.rules.map((r) => r.name)).toEqual([
      "1",
      "allow-web-https",
      "deny-spoke1-https",
      "2",
      "billing-to-db",
      "deny-internet",
      "3",
      "allow-onprem-rdp",
    ]);
    expect(result.provenance.map((p) => p.origin)).toEqual(
      billing.map((r) => ({
        zoneId: "billing",
        nsgId: "old-billing",
        nsgRuleId: r.id,
        name: r.name,
        priority: r.priority,
        direction: r.direction,
      })),
    );
    expect(result.proposedDefaults).toEqual([
      {
        zoneId: "billing",
        flags: {
          ...off,
          inboundFromVirtualNetwork: true,
          outboundToVirtualNetwork: true,
        },
      },
    ]);
    for (const [direction, source, destination, port, expected] of [
      ["inbound", "10.1.1.25", "10.1.4.8", 443, "allow"],
      ["inbound", "10.1.3.25", "10.1.4.8", 443, "deny"],
      ["inbound", "10.1.3.25", "10.1.4.8", 444, "allow"],
      ["inbound", "192.168.10.2", "10.1.4.8", 3389, "allow"],
      ["inbound", "192.168.11.2", "10.1.4.8", 3389, "deny"],
      ["inbound", "168.63.129.16", "10.1.4.8", 500, "allow"],
      ["outbound", "10.1.4.8", "10.1.3.25", 1433, "allow"],
      ["outbound", "10.1.4.8", "203.0.113.1", 443, "deny"],
    ] as const)
      expect(
        compare(base, billing, direction, source, destination, port),
      ).toEqual([expected, expected]);
    // The existing telnet deny deliberately closes this formerly inherited flow.
    expect(
      compare(base, billing, "inbound", "10.1.1.25", "10.1.4.8", 23),
    ).toEqual(["allow", "deny"]);
  });
  it("breaks a cycle toward closing and identifies the intersecting flow space", () => {
    const base = estate();
    base.zones.push(zone("app", 2));
    base.services.push(
      {
        kind: "service",
        id: "8080",
        name: "8080",
        protocol: "tcp",
        ports: { from: 8080, to: 8080 },
      },
      {
        kind: "service",
        id: "range",
        name: "range",
        protocol: "tcp",
        ports: { from: 8000, to: 8100 },
      },
    );
    base.rules = [
      rule("existing-allow", "allow", "spoke1", anyAddress.id, "8080"),
      rule("existing-deny", "deny", anyAddress.id, anyAddress.id, "range"),
    ];
    const rows = [
      legacy(
        "app-exception",
        "inbound",
        100,
        "allow",
        "10.1.2.0/24",
        "*",
        8080,
      ),
      {
        ...legacy(
          "deny-spoke",
          "inbound",
          200,
          "deny",
          "10.1.0.0/16",
          "*",
          8080,
        ),
        destinationPorts: { from: 8000, to: 8100 },
      },
    ];
    const result = proposal(base, rows);
    expect(
      ruleBaseSchema.parse(result.ruleBase).rules.map((r) => r.name),
    ).toEqual([
      "deny-spoke",
      "existing-allow",
      "existing-deny",
      "app-exception",
    ]);
    expect(result.notes).toContainEqual(
      expect.objectContaining({
        severity: "warning",
        code: "cycleClosure",
        intersection: {
          source: [["10.1.2.0/24"]],
          destination: [["10.1.4.0/24"]],
          services: [
            { protocol: "Tcp", destinationPorts: { from: 8080, to: 8080 } },
          ],
        },
      }),
    );
    for (const source of ["10.1.2.1", "10.1.1.1", "192.168.10.1"])
      for (const port of [7999, 8000, 8080, 8100, 8101]) {
        const [old, next] = compare(
          ruleBaseSchema.parse(result.ruleBase),
          rows,
          "inbound",
          source,
          "10.1.4.8",
          port,
        );
        if (source === "10.1.2.1" && port === 8080)
          expect([old, next]).toEqual(["allow", "deny"]);
        else expect(next).toBe(old);
      }
  });
});

it("keeps a far-side VirtualNetwork tag on the originating Zone only and clips the own address", () => {
  const base = estate();
  base.rules = [];
  const rows = [
    legacy(
      "vnet-exception",
      "inbound",
      110,
      "deny",
      "VirtualNetwork",
      "10.1.4.0/25",
      443,
    ),
  ];
  const result = proposal(base, rows);
  expect(result.notes.map((n) => n.code)).toEqual(["oneSidedVirtualNetwork"]);
  const nsgs = translate(ruleBaseSchema.parse(result.ruleBase), inventory);
  const placements = nsgs.flatMap((n) =>
    (["inbound", "outbound"] as const).flatMap((d) =>
      n[d]
        .filter((r) => r.origin.kind === "rule")
        .map((r) => [n.zoneId, d, r.source, r.destination]),
    ),
  );
  expect(placements).toEqual([
    ["billing", "inbound", ["VirtualNetwork"], ["10.1.4.0/25"]],
  ]);
  for (const [ip, verdict] of [
    ["10.1.4.127", "deny"],
    ["10.1.4.128", "allow"],
  ] as const)
    expect(
      compare(
        ruleBaseSchema.parse(result.ruleBase),
        rows,
        "inbound",
        "10.1.1.5",
        ip,
        443,
      ),
    ).toEqual([verdict, verdict]);
});

it("blocks unrepresentable matches without returning a widened Rule base", () => {
  const row = { ...billing[0], sourcePorts: { from: 1, to: 255 } };
  const result = proposal(estate(), [
    row,
    {
      ...billing[1],
      source: [
        "/subscriptions/sub/resourceGroups/rg/providers/Microsoft.Network/applicationSecurityGroups/clients",
      ],
    },
    legacy("scoped", "inbound", 210, "allow", "fe80::1%eth0", "*", 443),
  ]);
  expect(result.ruleBase).toBeNull();
  expect(result.notes.map((n) => [n.severity, n.code])).toEqual([
    ["blocking", "unsupportedMatch"],
    ["blocking", "unsupportedMatch"],
    ["blocking", "unsupportedMatch"],
  ]);
});

it("proposes defaults per Zone, including no NSG, opt-out and partial shadows", () => {
  const snapshots: ZoneImport[] = [
    { zoneId: "web", nsg: null },
    { zoneId: "db", nsg: null, preserveDefaults: false },
    {
      zoneId: "billing",
      nsg: {
        id: "old",
        rules: [
          legacy("partial", "outbound", 200, "deny", "*", "Internet", 443),
        ],
      },
    },
  ];
  const result = importNsgs(estate(), inventory, snapshots, opts);
  expect(
    result.proposedDefaults.map((p) => [p.zoneId, Object.values(p.flags)]),
  ).toEqual([
    ["billing", [true, true, true]],
    ["db", [false, false, false]],
    ["web", [true, true, true]],
  ]);
});

it("binds new ambiguous prefixes, drops disjoint own prefixes and reports protocol approximation", () => {
  const base = estate();
  base.rules = [];
  base.zones.push(zone("lab", 1, "lab"));
  const result = proposal(base, [
    legacy("bound", "inbound", 100, "allow", "10.1.1.16/28", "*"),
    legacy("disjoint", "inbound", 110, "deny", "*", "10.1.7.0/24"),
    { ...billing[2], protocol: "*" },
  ]);
  expect(result.notes.map((n) => n.code)).toEqual([
    "vnetBinding",
    "disjointOwnSide",
    "anyProtocolWithPorts",
  ]);
  expect(ruleBaseSchema.parse(result.ruleBase).addresses).toContainEqual(
    expect.objectContaining({
      prefix: "10.1.1.16/28",
      vnetBinding: ["spoke1"],
    }),
  );
  expect(
    ruleBaseSchema
      .parse(result.ruleBase)
      .rules.find((r) => r.name === "allow-onprem-rdp")?.service,
  ).toHaveLength(2);
  expect(result.provenance).toHaveLength(2);
});

it("preserves the intersection of outbound and inbound first matches across two imported NSGs", () => {
  const input = estate();
  input.rules = [];
  for (const z of input.zones) z.settings.egressPosture = "strict";
  const web = [
    legacy(
      "web-deny",
      "outbound",
      100,
      "deny",
      "10.1.1.128/25",
      "10.1.4.0/24",
      443,
    ),
    legacy("web-allow", "outbound", 200, "allow", "*", "10.1.4.0/24", 443),
  ];
  const billing = [
    legacy(
      "billing-deny",
      "inbound",
      100,
      "deny",
      "10.1.1.0/24",
      "10.1.4.128/25",
      443,
    ),
    legacy("billing-allow", "inbound", 200, "allow", "10.1.1.0/24", "*", 443),
  ];
  const result = importNsgs(
    input,
    inventory,
    [
      { zoneId: "web", nsg: { id: "old-web", rules: web } },
      { zoneId: "billing", nsg: { id: "old-billing", rules: billing } },
    ],
    opts,
  );
  const nsgs = translate(ruleBaseSchema.parse(result.ruleBase), inventory);
  const from = nsgs.find((n) => n.zoneId === "web");
  const to = nsgs.find((n) => n.zoneId === "billing");
  if (!from || !to) throw new Error("Missing fixture NSG");
  for (const source of ["10.1.1.127", "10.1.1.128"])
    for (const destination of ["10.1.4.127", "10.1.4.128"])
      for (const port of [442, 443, 444]) {
        const packet = { source, destination, port };
        const allowed = (
          rows: readonly Pick<
            LegacyRule,
            | "protocol"
            | "source"
            | "destination"
            | "destinationPorts"
            | "access"
          >[],
        ) => firstMatch(rows, packet)?.access === "allow";
        const old =
          allowed(legacyRows(web, "outbound")) &&
          allowed(legacyRows(billing, "inbound"));
        const next =
          allowed(from.outbound.toSorted((a, b) => a.priority - b.priority)) &&
          allowed(to.inbound.toSorted((a, b) => a.priority - b.priority));
        expect(next, JSON.stringify(packet)).toBe(old);
        expect(old).toBe(
          port !== 443 ||
            (source.endsWith(".127") && destination.endsWith(".127")),
        );
      }
});

it("prefers the lowest gap outside a Folder, and reports forced placement", () => {
  const input = estate();
  const folders = new Map([
    ["1", "network"],
    ["2", "network"],
  ]);
  const free = proposal(input, billing, { ...opts, folders });
  const names = (base: RuleBase | null) =>
    ruleBaseSchema.parse(base).rules.map((r) => r.name);
  expect(names(free.ruleBase).slice(0, 4)).toEqual([
    "allow-web-https",
    "deny-spoke1-https",
    "1",
    "2",
  ]);
  expect(free.notes.filter((n) => n.code === "insideFolder")).toEqual([]);
  input.rules[0] = rule("1", "deny", anyAddress.id, anyAddress.id, "https");
  const forced = proposal(input, billing, { ...opts, folders });
  expect(names(forced.ruleBase).slice(0, 4)).toEqual([
    "1",
    "allow-web-https",
    "deny-spoke1-https",
    "2",
  ]);
  expect(forced.notes.filter((n) => n.code === "insideFolder")).toHaveLength(2);
});

it("retains a reachable deny-all above intra-Zone and egress exceptions", () => {
  const input = estate();
  input.rules = [];
  const rows = [
    legacy("deny-all", "outbound", 100, "deny", "*", "*"),
    legacy("unreachable", "outbound", 110, "deny", "*", "*"),
  ];
  const result = proposal(input, rows);
  const base = ruleBaseSchema.parse(result.ruleBase);
  expect(base.rules.map((r) => r.name)).toEqual(["deny-all"]);
  expect(result.notes.map((n) => n.code)).toEqual(["redundantDenyAll"]);
  for (const dst of ["10.1.4.25", "10.1.1.25", "203.0.113.1"])
    expect(compare(base, rows, "outbound", "10.1.4.1", dst, 444)).toEqual([
      "deny",
      "deny",
    ]);
});

it("matches exact inventory resources before creating a literal, including a connected peer", () => {
  const input = estate();
  const hub = zone("hub-clients", 9, "hub");
  hub.prefixes = ["10.0.9.0/24"];
  input.zones.push(hub);
  const facts = {
    ...inventory,
    subnets: [
      ...input.zones.map((z) => ({
        id: z.subnetId,
        prefixes: z.prefixes,
        vnetId: z.vnetId,
      })),
      { id: "management", prefixes: ["10.0.8.0/24"], vnetId: "hub" },
    ],
    vnets: [
      {
        id: "spoke1",
        addressSpaces: ["10.1.0.0/16"],
        peerings: [
          {
            remoteVnetId: "HUB",
            connected: true,
            allowVirtualNetworkAccess: true,
            coversWholeVnet: true,
          },
        ],
      },
      { id: "hub", addressSpaces: ["10.0.0.0/16"], peerings: [] },
    ],
  };
  const rows = [
    "10.0.9.0/24",
    "10.0.8.0/24",
    "10.0.0.0/16",
    "10.0.0.0/8",
    "192.168.1.2/32",
  ].map((src, i) =>
    legacy(
      src.replaceAll("/", "-"),
      "inbound",
      100 + i,
      "allow",
      src,
      "*",
      443,
    ),
  );
  const result = importNsgs(
    input,
    facts,
    [{ zoneId: "billing", nsg: { id: "old", rules: rows } }],
    opts,
  );
  const base = ruleBaseSchema.parse(result.ruleBase);
  const imported = base.rules.filter((r) =>
    result.provenance.some((p) => p.ruleId === r.id),
  );
  expect(
    imported.map(
      (r) =>
        base.addresses.find((a) => a.id === r.source[0])?.kind ?? r.source[0],
    ),
  ).toEqual(["hub-clients", "subnet", "vnet", "cidr", "ip"]);
  expect(imported[3]?.source).toEqual(["net-10"]);
  expect(translate(base, facts)).toHaveLength(4);
});

it("reports legacy load balancer exceptions with their original identity", () => {
  const input = estate();
  input.rules = [];
  const rows = [
    legacy("lb-deny", "inbound", 100, "deny", "AzureLoadBalancer", "*", 443),
    legacy("lb-allow", "inbound", 110, "allow", "AzureLoadBalancer", "*"),
  ];
  const result = proposal(input, rows);
  expect(result.notes.map((n) => [n.severity, n.code])).toEqual([
    ["warning", "platformDeny"],
    ["info", "platformAllow"],
  ]);
  expect(
    compare(
      ruleBaseSchema.parse(result.ruleBase),
      rows,
      "inbound",
      "168.63.129.16",
      "10.1.4.8",
      443,
    ),
  ).toEqual(["deny", "allow"]);
});

it("suppresses a default when custom rules jointly cover both halves of the subnet", () => {
  const result = proposal(estate(), [
    legacy("lower", "outbound", 100, "allow", "10.1.4.0/25", "Internet"),
    legacy("upper", "outbound", 200, "deny", "10.1.4.128/25", "Internet"),
  ]);
  expect(result.proposedDefaults[0]?.flags).toEqual({
    inboundFromVirtualNetwork: true,
    outboundToVirtualNetwork: true,
    outboundToInternet: false,
  });
  expect(result.provenance.map((p) => p.ruleId)).toEqual(["100", "101"]);
});

it("keeps both NSG exceptions on disconnected VNets with identical subnet prefixes", () => {
  const input = estate();
  input.zones = [zone("a", 0, "A"), zone("b", 0, "B")];
  input.rules = [];
  const rows = [
    legacy("allow-443", "inbound", 100, "allow", "203.0.113.7", "*", 443),
    {
      ...legacy("deny-range", "inbound", 200, "deny", "203.0.113.7", "*", 443),
      destinationPorts: { from: 400, to: 500 },
    },
  ];
  const result = importNsgs(
    input,
    inventory,
    input.zones.map((z) => ({
      zoneId: z.id,
      nsg: { id: "legacy-" + z.id, rules: rows },
    })),
    opts,
  );
  expect(result.notes.filter((n) => n.code === "cycleClosure")).toEqual([]);
  for (const n of translate(ruleBaseSchema.parse(result.ruleBase), inventory)) {
    for (const port of [399, 400, 443, 500, 501]) {
      const packet = { source: "203.0.113.7", destination: "10.1.0.7", port };
      expect(firstMatch(n.inbound, packet)?.access).toBe(
        firstMatch(legacyRows(rows, "inbound"), packet)?.access,
      );
    }
  }
});

it("proves both opening and closing existing Rule notes against the actual NSGs in each direction", () => {
  const input = estate();
  for (const z of input.zones) z.settings.egressPosture = "strict";
  input.addresses.push(
    { kind: "ip", id: "external", name: "external", address: "203.0.113.7" },
    { kind: "serviceTag", id: "vnet-tag", name: "vnet", tag: "VirtualNetwork" },
  );
  input.rules = [
    rule("open-in", "allow", "external", "billing", "https"),
    rule("close-in", "deny", "vnet-tag", "billing", "sql"),
    rule("open-out", "allow", "billing", "external", "https"),
    rule("close-out", "deny", "billing", "vnet-tag", "sql"),
    rule("same-in", "allow", "web", "billing", "https"),
    rule("same-out", "allow", "billing", "web", "https"),
    rule("shadow-in", "deny", "external", "billing", "https"),
    rule("shadow-out", "deny", "billing", "external", "https"),
  ];
  const result = proposal(input, []);
  const notes = result.notes.filter(
    (n) => n.code === "existingRuleOpens" || n.code === "existingRuleCloses",
  );
  expect(notes.map((n) => n.existingRuleId).sort()).toEqual([
    "close-in",
    "close-out",
    "open-in",
    "open-out",
  ]);
  const target = translate(
    ruleBaseSchema.parse(result.ruleBase),
    inventory,
  ).find((n) => n.zoneId === "billing");
  if (!target) throw new Error("Missing billing target");
  for (const n of notes) {
    const packet = {
      source: n.witness.source,
      destination: n.witness.destination,
      port: n.witness.destinationPort,
    };
    const old = firstMatch(legacyRows([], n.direction), packet);
    const next = firstMatch(target[n.direction], packet);
    expect([old?.access, next?.access]).toEqual(
      n.code === "existingRuleOpens" ? ["deny", "allow"] : ["allow", "deny"],
    );
    expect(n).toMatchObject({
      zoneId: "billing",
      nsgId: "old-billing",
      managedNsgId: "nsg-billing",
      severity: n.code === "existingRuleOpens" ? "warning" : "info",
      previous: {
        kind: "azureDefault",
        name:
          old?.name === "vnet"
            ? n.direction === "inbound"
              ? "AllowVnetInBound"
              : "AllowVnetOutBound"
            : n.direction === "inbound"
              ? "DenyAllInBound"
              : "DenyAllOutBound",
      },
      witness: { protocol: "Tcp" },
    });
    expect(next?.origin).toEqual({ kind: "rule", ruleId: n.existingRuleId });
  }
});

it("reports only a real change across a reordered allow and deny", () => {
  const input = estate();
  input.rules = [
    rule("existing-allow", "allow", "spoke1", anyAddress.id, "https"),
    rule("existing-deny", "deny", anyAddress.id, anyAddress.id, "https"),
  ];
  const allow = legacy(
    "exception",
    "inbound",
    110,
    "allow",
    "10.1.1.0/24",
    "*",
    443,
  );
  const deny = {
    ...legacy("broad", "inbound", 120, "deny", "10.1.0.0/16", "*", 443),
    destinationPorts: { from: 400, to: 500 },
  };
  for (const [higher, shouldClose] of [
    ["10.1.1.0/24", false],
    ["10.1.1.0/25", true],
  ] as const) {
    const rows = [
      legacy("already-denied", "inbound", 100, "deny", higher, "*", 443),
      allow,
      deny,
    ];
    const result = proposal(input, rows);
    const base = ruleBaseSchema.parse(result.ruleBase);
    const closures = result.notes.filter((n) => n.code === "cycleClosure");
    expect(closures).toHaveLength(shouldClose ? 1 : 0);
    for (const n of closures) {
      const w = n.witness;
      expect(
        compare(
          base,
          rows,
          "inbound",
          w.source,
          w.destination,
          w.destinationPort,
        ),
      ).toEqual(["allow", "deny"]);
    }
    expect(
      compare(base, rows, "inbound", "10.1.1.10", "10.1.4.8", 443),
    ).toEqual(["deny", "deny"]);
  }
});

it("exhausts a default across both halves of the far address family and leaves a partial service gap reachable", () => {
  const input = estate();
  input.rules = [];
  const halves = ["0.0.0.0/1", "128.0.0.0/1"];
  const rows = halves.flatMap((far, i) => [
    legacy("in" + String(i), "inbound", 100 + i, "deny", far, "*"),
    legacy("out" + String(i), "outbound", 100 + i, "deny", "*", far),
  ]);
  expect(proposal(input, rows).proposedDefaults[0]?.flags).toEqual(off);
  const gap = rows.map((r) =>
    r.name === "out1" ? { ...r, protocol: "Tcp" as const } : r,
  );
  expect(proposal(input, gap).proposedDefaults[0]?.flags).toEqual({
    ...off,
    outboundToInternet: true,
    outboundToVirtualNetwork: true,
  });
});

it("keeps a reachable IPv6 default after all IPv4 matches are exhausted", () => {
  const input = estate();
  input.rules = [];
  const subnets = input.zones.map((z) => ({
    id: z.subnetId,
    vnetId: z.vnetId,
    prefixes:
      z.id === "billing" ? [...z.prefixes, "2001:db8:4::/64"] : z.prefixes,
  }));
  const halves = ["0.0.0.0/1", "128.0.0.0/1"];
  const rows = halves.flatMap((far, i) => [
    legacy("in" + String(i), "inbound", 100 + i, "deny", far, "*"),
    legacy("out" + String(i), "outbound", 100 + i, "deny", "*", far),
  ]);
  const result = importNsgs(
    input,
    { ...inventory, subnets },
    [{ zoneId: "billing", nsg: { id: "old", rules: rows } }],
    opts,
  );
  expect(result.proposedDefaults[0]?.flags).toEqual({
    inboundFromVirtualNetwork: true,
    outboundToVirtualNetwork: true,
    outboundToInternet: true,
  });
  const target = translate(ruleBaseSchema.parse(result.ruleBase), {
    ...inventory,
    subnets,
  }).find((n) => n.zoneId === "billing");
  expect(
    target?.outbound.some((r) => r.name === "nsgfw-inherit-out-internet"),
  ).toBe(true);
});

it("imports IPv6 host and CIDR matches on a dual-stack Zone without opening IPv4 or adjacent IPv6 traffic", () => {
  const input = estate();
  input.rules = [];
  const target = input.zones.find((z) => z.id === "billing");
  if (!target) throw new Error("Missing billing Zone");
  target.prefixes.push("fd00:3:0:2::/64");
  const rows = [
    legacy(
      "v6-client",
      "inbound",
      120,
      "allow",
      "2001:db8::123/128",
      "fd00:3:0:2::8",
      443,
    ),
    legacy(
      "v6-net",
      "inbound",
      130,
      "allow",
      "2001:db9:1::1/32",
      "fd00:3:0:2::/65",
      22,
    ),
  ];
  const result = proposal(input, rows);
  const imported = ruleBaseSchema.parse(result.ruleBase);
  expect(imported.addresses).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: "ip", address: "2001:db8::123" }),
      expect.objectContaining({ kind: "ip", address: "fd00:3:0:2::8" }),
      expect.objectContaining({ kind: "cidr", prefix: "2001:db9::/32" }),
      expect.objectContaining({ kind: "cidr", prefix: "fd00:3:0:2::/65" }),
    ]),
  );
  for (const [source, destination, port, verdict] of [
    ["2001:db8::123", "fd00:3:0:2::8", 443, "allow"],
    ["2001:db8::124", "fd00:3:0:2::8", 443, "deny"],
    ["2001:db9:2::3", "fd00:3:0:2::9", 22, "allow"],
    ["2001:db9:2::3", "fd00:3:0:2:8000::9", 22, "deny"],
    ["198.51.100.2", "10.1.4.8", 443, "deny"],
  ] as const)
    expect(
      compare(imported, rows, "inbound", source, destination, port),
    ).toEqual([verdict, verdict]);
});

it("names the displaced custom rule when the existing deny wins", () => {
  const input = estate();
  input.rules = [rule("existing-deny", "deny", "web", "billing", "https")];
  const rows = [
    legacy("exception", "inbound", 110, "allow", "10.1.1.0/24", "*", 443),
  ];
  const result = proposal(input, rows);
  const changes = result.notes.filter((n) => n.code === "existingRuleCloses");
  expect(changes).toHaveLength(1);
  const change = changes[0];
  if (!change) throw new Error("Missing existing deny note");
  expect(change.previous).toEqual({
    kind: "custom",
    id: "legacy/exception",
    name: "exception",
    priority: 110,
    access: "allow",
  });
  const w = change.witness;
  expect(
    compare(
      ruleBaseSchema.parse(result.ruleBase),
      rows,
      "inbound",
      w.source,
      w.destination,
      w.destinationPort,
    ),
  ).toEqual(["allow", "deny"]);
});

it("reuses only a verified existing far-side External ASG Address in Import", () => {
  const base = estate();
  const id =
    "/subscriptions/00000000-0000-4000-8000-000000000120/resourcegroups/apps/providers/microsoft.network/applicationsecuritygroups/import-peer";
  const object = {
    kind: "externalAsg",
    id: "import-peer-asg",
    name: "Import peer",
    asgId: id,
  } as const;
  base.addresses.push(object);
  const row = legacy(
    "allow-existing-external-asg",
    "inbound",
    100,
    "allow",
    id.toUpperCase(),
    "*",
    443,
  );
  const options = {
    zoneId: "billing",
    nsg: { id: "old-billing", rules: [row] },
    effectiveRules: [{ ...row, source: ["192.0.2.120"] }],
  };
  const observed = {
    id,
    members: [
      {
        id: id.replace("applicationsecuritygroups", "networkinterfaces"),
        addresses: [{ subnetId: "peer-subnet", address: "192.0.2.120" }],
      },
    ],
    ipv6OnlyMemberIds: [],
  };
  const result = importNsgs(
    base,
    { ...inventory, externalAsgs: [observed] },
    [options],
    opts,
  );
  expect(result.ruleBase?.rules).toContainEqual(
    expect.objectContaining({ source: [object.id], destination: ["billing"] }),
  );
  expect(
    result.ruleBase?.addresses.filter((a) => a.kind === "externalAsg"),
  ).toEqual([object]);

  for (const externalAsgs of [
    [],
    [{ ...observed, missing: true as const }],
    [{ id, addresses: ["192.0.2.120"] }],
  ]) {
    const blocked = importNsgs(
      base,
      { ...inventory, externalAsgs },
      [options],
      opts,
    );
    expect(blocked.notes).toContainEqual(
      expect.objectContaining({ severity: "blocking" }),
    );
  }
});

it("warns about a flow that a cycle break closes on the other onboarded Zone", () => {
  // web and billing are onboarded together. Their legacy NSGs both allow
  // billing -> web on tcp/443: billing's outbound allow-vnet matches first,
  // and web's inbound allow-all matches first.
  const input = estate();
  input.rules = [];
  const billingRows = [
    legacy("allow-vnet", "outbound", 100, "allow", "*", "10.1.0.0/16"),
    legacy("deny-web-https", "outbound", 110, "deny", "*", "10.1.1.0/24", 443),
  ];
  const webRows = [
    legacy("allow-all", "inbound", 100, "allow", "*", "10.1.1.0/24"),
    {
      ...legacy("deny-billing", "inbound", 110, "deny", "10.1.4.0/25", "*"),
      protocol: "Tcp" as const,
      destinationPorts: { from: 400, to: 500 },
    },
  ];
  const result = importNsgs(
    input,
    inventory,
    [
      { zoneId: "billing", nsg: { id: "old-billing", rules: billingRows } },
      { zoneId: "web", nsg: { id: "old-web", rules: webRows } },
    ],
    opts,
  );
  const base = ruleBaseSchema.parse(result.ruleBase);
  const nsgs = translate(base, inventory);
  const verdict = (zoneId: string, direction: LegacyRule["direction"]) => {
    const nsg = nsgs.find((n) => n.zoneId === zoneId);
    if (!nsg) throw new Error("Missing NSG " + zoneId);
    return firstMatch(
      nsg[direction].toSorted((a, b) => a.priority - b.priority),
      { source: "10.1.4.200", destination: "10.1.1.5", port: 443 },
    )?.access;
  };
  // The constraints form a cycle; the break moves billing's deny above its
  // own allow-vnet, and the deny lands on web's inbound NSG.
  expect(base.rules.map((r) => r.name)).toEqual([
    "deny-web-https",
    "allow-all",
    "deny-billing",
    "allow-vnet",
  ]);
  // Both legacy NSGs allowed billing -> web:443; web now denies it.
  expect([verdict("billing", "outbound"), verdict("web", "inbound")]).toEqual([
    "allow",
    "deny",
  ]);
  // ADR 0011: a cycle break only closes flows, and a warning Import note
  // lists the closed flows.
  expect(result.notes).toContainEqual(
    expect.objectContaining({ severity: "warning", code: "cycleClosure" }),
  );
});
