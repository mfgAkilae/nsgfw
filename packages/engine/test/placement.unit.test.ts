import {
  anyAddress,
  anyService,
  ruleBaseSchema,
  type Rule,
  type RuleBase,
  type Zone,
} from "@nsgfw/model";
import { describe, expect, it } from "vitest";
import { portRanges } from "../src/packing.js";
import {
  translate,
  type ManagedNsg,
  type NsgRule,
  type PlacementInventory,
} from "../src/index.js";

const inventory: PlacementInventory = {
  applicationGatewayV2SubnetIds: [],
  outsideZonePrefixes: [],
};
const inheritNone = {
  inboundFromVirtualNetwork: false,
  outboundToVirtualNetwork: false,
  outboundToInternet: false,
};

function zone(
  id: string,
  prefix: string,
  egressPosture: Zone["settings"]["egressPosture"] = "destination-enforced",
): Zone {
  return {
    id,
    name: id,
    managedNsgId: `nsg-spoke1-${id}`,
    environmentId: "example",
    vnetId: "spoke1",
    subnetId: `subnet-${id}`,
    prefixes: [prefix],
    settings: {
      egressPosture,
      extraPrefixes: [],
      inheritedDefaults: { ...inheritNone },
    },
  };
}

function rule(id: string, overrides: Partial<Rule> = {}): Rule {
  return {
    id,
    name: "Web to database",
    source: ["web"],
    destination: ["db"],
    service: ["mssql"],
    action: "allow",
    enabled: true,
    comment: "",
    ticketReference: "",
    owner: { kind: "group", id: "editors" },
    ...overrides,
  };
}

function estate(
  rules: Rule[],
  zones = [zone("web", "10.1.1.0/24", "strict"), zone("db", "10.1.3.0/24")],
): RuleBase {
  return ruleBaseSchema.parse({
    zones,
    rules,
    addresses: [],
    serviceGroups: [],
    services: [
      {
        kind: "service",
        id: "mssql",
        name: "SQL",
        protocol: "tcp",
        ports: { from: 1433, to: 1433 },
      },
    ],
  });
}

function target(nsgs: ManagedNsg[], id: string) {
  const result = nsgs.find((nsg) => nsg.zoneId === id);
  if (!result) throw new Error(`Missing NSG for ${id}`);
  return result;
}

function fromRules(rules: NsgRule[]) {
  return rules.filter((entry) => entry.origin.kind === "rule");
}

function ids(rules: NsgRule[]) {
  return rules.flatMap((entry) =>
    entry.origin.kind === "rule" ? [entry.origin.ruleId] : [],
  );
}

function placementSummary(nsgs: ManagedNsg[]) {
  return nsgs.map((nsg) => [nsg.zoneId, ids(nsg.inbound), ids(nsg.outbound)]);
}

// In this fixture the first packet is TCP/1433 between two addresses in the db prefix.
function intraZoneWinner(rules: NsgRule[]) {
  return rules.find(
    (entry) =>
      (entry.protocol === "Tcp" || entry.protocol === "*") &&
      portRanges(entry.destinationPorts).some(
        (p) => p.from <= 1433 && 1433 <= p.to,
      ) &&
      [entry.source, entry.destination].every(
        (side) => side.includes("10.1.3.0/24") || side.includes("*"),
      ),
  );
}

describe("Zone placement", () => {
  it("matches the strict-source web → db mssql row of worked example 5, including both directions and ports", () => {
    const result = translate(estate([rule("1")]), inventory);
    expect(placementSummary(result)).toEqual([
      ["web", [], ["1"]],
      ["db", ["1"], []],
    ]);
    const expected = {
      priority: 2100,
      origin: { kind: "rule", ruleId: "1" },
      access: "allow",
      source: ["10.1.1.0/24"],
      destination: ["10.1.3.0/24"],
      protocol: "Tcp",
      sourcePorts: "*",
      destinationPorts: { from: 1433, to: 1433 },
    };
    expect(fromRules(target(result, "web").outbound)).toMatchObject([
      { ...expected, name: "nsgfw-r1-out-5a053af7" },
    ]);
    expect(fromRules(target(result, "db").inbound)).toMatchObject([
      { ...expected, name: "nsgfw-r1-in-5a053af7" },
    ]);
    expect(result.map((nsg) => nsg.managedNsgId)).toEqual([
      "nsg-spoke1-web",
      "nsg-spoke1-db",
    ]);
  });

  it("matches the destination-enforced row of example 5 and restores outbound placement outside Internal address space", () => {
    const base = estate(
      [rule("1")],
      [zone("web", "10.1.1.0/24"), zone("db", "10.1.3.0/24")],
    );
    const result = translate(base, inventory);
    expect(placementSummary(result)).toEqual([
      ["web", [], []],
      ["db", ["1"], []],
    ]);
    expect(target(result, "web").outbound).toContainEqual(
      expect.objectContaining({
        priority: 4094,
        access: "allow",
        destination: ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"],
      }),
    );
    base.internalAddressSpace = ["10.1.3.0/25", "10.1.3.128/25"];
    expect(ids(target(translate(base, inventory), "web").outbound)).toEqual([]);
    base.internalAddressSpace = ["10.1.3.0/25"];
    expect(ids(target(translate(base, inventory), "web").outbound)).toEqual([
      "1",
    ]);
    base.internalAddressSpace = [];
    const outbound = target(translate(base, inventory), "web").outbound;
    expect(ids(outbound)).toEqual(["1"]);
    expect(outbound.map((r) => r.priority)).toEqual([2100, 4080, 4096]);
  });

  it("keeps Rule IDs distinct and resolves overlapping Rules before the Intra-zone default in either direction", () => {
    const deny = rule("deny", { source: ["db"], action: "deny" });
    const allow = rule("allow", { source: ["db"], service: [anyService.id] });
    const db = zone("db", "10.1.3.0/24", "strict");
    for (const rules of [
      [deny, allow],
      [allow, deny],
      [{ ...deny, enabled: false }, allow],
      [],
    ]) {
      const nsg = target(translate(estate(rules, [db]), inventory), "db");
      const active = rules.filter((r) => r.enabled);
      for (const entries of [nsg.inbound, nsg.outbound]) {
        expect(ids(entries)).toEqual(active.map((r) => r.id));
        expect(entries.map((r) => r.priority)).toEqual(
          entries.map((r) => r.priority).toSorted((a, b) => a - b),
        );
        const winner = intraZoneWinner(entries);
        expect(winner?.origin).toEqual(
          active[0]
            ? { kind: "rule", ruleId: active[0].id }
            : { kind: "system", element: "intraZoneDefault" },
        );
        expect(winner?.access).toBe(active[0]?.action ?? "allow");
      }
    }
  });

  it("prunes the own side, retains the whole far side and deduplicates repeated references and covered Extra prefixes", () => {
    const app = zone("app", "10.1.2.0/24", "strict");
    app.settings.extraPrefixes.push(
      "10.9.0.0/24",
      "10.9.0.0/16",
      "10.9.9.0/24",
    );
    const base = estate(
      [
        rule("direct", {
          source: ["app", "web", "app"],
          destination: ["db", "db"],
        }),
      ],
      [
        zone("web", "10.1.1.0/24", "strict"),
        app,
        zone("db", "10.1.3.0/24"),
        zone("labapp", "10.1.2.0/24"),
      ],
    );
    const result = translate(base, inventory);
    expect(placementSummary(result)).toEqual([
      ["web", [], ["direct"]],
      ["app", [], ["direct"]],
      ["db", ["direct"], []],
      ["labapp", [], []],
    ]);
    expect(fromRules(target(result, "app").outbound)[0]?.source).toEqual([
      "10.1.2.0/24",
      "10.9.0.0/16",
    ]);
    expect(fromRules(target(result, "db").inbound)[0]?.source).toEqual([
      "10.1.1.0/24",
      "10.1.2.0/24",
      "10.9.0.0/16",
    ]);
    for (const entries of [
      target(result, "app").inbound,
      target(result, "app").outbound,
    ]) {
      expect(entries.find((r) => r.priority === 4080)).toMatchObject({
        source: ["10.1.2.0/24", "10.9.0.0/16"],
        destination: ["10.1.2.0/24", "10.9.0.0/16"],
      });
    }
  });

  it("keeps a needed outbound deny and only overlapping earlier allows for an unfiltered endpoint (examples 5 and 17)", () => {
    const web = zone("web", "10.1.1.0/24");
    const db = zone("db", "10.1.3.0/24");
    const rules = [
      rule("tcp-other-port", { service: ["next-port"] }),
      rule("udp", { service: ["udp-sql"] }),
      rule("tcp-range", { service: ["range"] }),
      rule("any-protocol", { service: [anyService.id] }),
      rule("block", { action: "deny" }),
      rule("later"),
    ];
    const base = estate([], [web, db]);
    base.services.push(
      {
        kind: "service",
        id: "next-port",
        name: "Other",
        protocol: "tcp",
        ports: { from: 1434, to: 1434 },
      },
      {
        kind: "service",
        id: "udp-sql",
        name: "UDP",
        protocol: "udp",
        ports: { from: 1433, to: 1433 },
      },
      {
        kind: "service",
        id: "range",
        name: "Range",
        protocol: "tcp",
        ports: { from: 1400, to: 1433 },
      },
    );
    const model = ruleBaseSchema.parse({ ...base, rules });
    expect(ids(target(translate(model, inventory), "web").outbound)).toEqual(
      [],
    );
    for (const outsideZonePrefixes of [["10.1.3.4/32"], ["10.1.0.0/16"]]) {
      const result = translate(model, { ...inventory, outsideZonePrefixes });
      expect(ids(target(result, "web").outbound)).toEqual([
        "tcp-range",
        "any-protocol",
        "block",
      ]);
      expect(ids(target(result, "db").inbound)).toEqual(rules.map((r) => r.id));
    }
  });

  it("writes nothing for a disabled Rule and returns the same bytes for independent copies of the inputs", () => {
    const base = estate([
      rule("enabled"),
      rule("disabled", { enabled: false, source: [anyAddress.id] }),
    ]);
    const before = structuredClone(base);
    const facts = structuredClone(inventory);
    const first = translate(base, facts);
    expect(base).toEqual(before);
    expect(facts).toEqual(inventory);
    expect(
      JSON.stringify(
        translate(structuredClone(base), structuredClone(inventory)),
      ),
    ).toBe(JSON.stringify(first));
    expect(translate({ ...base, rules: [rule("enabled")] }, facts)).toEqual(
      first,
    );
  });

  it("refuses unsupported active selectors instead of returning a partial policy", () => {
    const base = estate([
      rule("valid-first"),
      rule("unsupported", { destination: [anyAddress.id] }),
    ]);
    expect(() => translate(base, inventory)).toThrow(/Zone reference/);
    base.serviceGroups = [
      {
        kind: "serviceGroup",
        id: "group",
        name: "Services",
        members: ["mssql"],
      },
    ];
    base.rules[1] = rule("group", { service: ["group"] });
    expect(() => translate(ruleBaseSchema.parse(base), inventory)).toThrow(
      /direct Service/,
    );
    base.services.push({
      kind: "service",
      id: "dns",
      name: "DNS",
      protocol: "udp",
      ports: { from: 53, to: 53 },
    });
    base.rules[1] = rule("multi", { service: ["mssql", "dns"] });
    expect(
      fromRules(
        target(translate(ruleBaseSchema.parse(base), inventory), "db").inbound,
      )
        .slice(-2)
        .map((r) => r.protocol),
    ).toEqual(["Tcp", "Udp"]);
    base.rules[1].service.push(anyService.id);
    expect(
      fromRules(
        target(translate(ruleBaseSchema.parse(base), inventory), "db").inbound,
      ).at(-1),
    ).toMatchObject({
      origin: { kind: "rule", ruleId: "multi" },
      protocol: "*",
      destinationPorts: "*",
    });
  });
});

describe("Managed NSG frame", () => {
  it("emits the mandatory bands of worked example 6 on every NSG, including a Zone without Rules", () => {
    const result = translate(
      estate(
        [],
        [zone("db", "10.1.3.0/24"), zone("web", "10.1.1.0/24", "strict")],
      ),
      inventory,
    );
    for (const nsg of result) {
      const prefix = nsg.zoneId === "db" ? "10.1.3.0/24" : "10.1.1.0/24";
      const frameRows = (rules: NsgRule[]) =>
        rules.map((r) => [
          r.name,
          r.priority,
          r.access,
          r.source,
          r.destination,
          r.origin,
        ]);
      const any = ["*"];
      const platform = { kind: "system", element: "platformException" };
      const intra = { kind: "system", element: "intraZoneDefault" };
      const deny = { kind: "system", element: "denyAll" };
      const egress = { kind: "system", element: "egressAllow" };
      expect(frameRows(nsg.inbound)).toEqual([
        [
          "nsgfw-platform-lb",
          100,
          "allow",
          ["AzureLoadBalancer"],
          any,
          platform,
        ],
        ["nsgfw-intrazone-in-v4", 4080, "allow", [prefix], [prefix], intra],
        ["nsgfw-denyall-in", 4096, "deny", any, any, deny],
      ]);
      expect(frameRows(nsg.outbound)).toEqual([
        ["nsgfw-intrazone-out-v4", 4080, "allow", [prefix], [prefix], intra],
        ...(nsg.zoneId === "db"
          ? [
              [
                "nsgfw-egress-internal-v4",
                4094,
                "allow",
                any,
                ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"],
                egress,
              ],
              [
                "nsgfw-egress-internal-v6",
                4095,
                "allow",
                any,
                ["fc00::/7"],
                egress,
              ],
            ]
          : []),
        ["nsgfw-denyall-out", 4096, "deny", any, any, deny],
      ]);
      for (const entry of [...nsg.inbound, ...nsg.outbound])
        expect(entry).toMatchObject({
          protocol: "*",
          sourcePorts: "*",
          destinationPorts: "*",
        });
    }
  });

  it.each(["destination-enforced", "strict"] as const)(
    "honors the Application Gateway v2 exception with %s egress",
    (posture) => {
      const gw = zone("gateway", "10.0.1.0/24", posture);
      const rules = [
        rule("allow", { source: [gw.id] }),
        rule("deny", { source: [gw.id], action: "deny" }),
        rule("incoming", {
          source: ["db"],
          destination: [gw.id],
          action: "deny",
        }),
      ];
      const result = translate(
        estate(rules, [gw, zone("db", "10.1.3.0/24", "strict")]),
        {
          ...inventory,
          applicationGatewayV2SubnetIds: [gw.subnetId.toUpperCase()],
        },
      );
      expect(placementSummary(result)).toEqual([
        ["gateway", ["incoming"], ["allow"]],
        ["db", ["allow", "deny"], ["incoming"]],
      ]);
      expect(target(result, "gateway").outbound.map((r) => r.priority)).toEqual(
        [2100, 4080],
      );
      expect(target(result, "gateway").inbound.at(-1)).toMatchObject({
        priority: 4096,
        access: "deny",
      });
    },
  );

  it("rejects oversized policies against the Azure quota before exhausting the Rules band", () => {
    const base = estate(
      Array.from({ length: 3961 }, (_, i) => rule(String(i))),
    );
    expect(() => translate(base, inventory)).toThrow(
      /nsg-spoke1-web: 3966 rulesPerNsg, limit 1994/,
    );
  });

  it("refuses active Inherited defaults until their translation is available", () => {
    const db = zone("db", "10.1.3.0/24");
    db.settings.inheritedDefaults.outboundToVirtualNetwork = true;
    expect(() => translate(estate([], [db]), inventory)).toThrow(
      /Inherited defaults/,
    );
  });
});

it.each(["icmp", "esp", "ah", "udp", "tcp"] as const)(
  "retains %s with all destination ports",
  (protocol) => {
    const base = estate([]);
    const identity = {
      kind: "service",
      name: "Test service",
      id: "svc",
    } as const;
    base.services.push(
      protocol === "tcp" || protocol === "udp"
        ? { ...identity, protocol, ports: { from: 0, to: 65535 } }
        : { ...identity, protocol },
    );
    base.rules.push(rule("1", { service: ["svc", "svc"] }));
    const result = translate(ruleBaseSchema.parse(base), inventory);
    expect(fromRules(target(result, "web").outbound)[0]).toMatchObject({
      protocol: protocol.charAt(0).toUpperCase() + protocol.slice(1),
      destinationPorts: "*",
    });
  },
);

it("retains an outbound augmented allow when a later deny intersects its second port range", () => {
  const model = estate(
    [],
    [zone("web", "10.1.1.0/24"), zone("db", "10.1.3.0/24")],
  );
  model.services.push({
    kind: "service",
    id: "alt",
    name: "alternate",
    protocol: "tcp",
    ports: { from: 8443, to: 8443 },
  });
  model.rules.push(
    rule("allow", { service: ["mssql", "alt"] }),
    rule("deny", { action: "deny", service: ["alt"] }),
  );
  const facts = { ...inventory, outsideZonePrefixes: ["10.1.3.3/32"] };
  expect(ids(target(translate(model, facts), "web").outbound)).toEqual([
    "allow",
    "deny",
  ]);
  model.rules[0]?.service.splice(1);
  expect(ids(target(translate(model, facts), "web").outbound)).toEqual([
    "deny",
  ]);
});
