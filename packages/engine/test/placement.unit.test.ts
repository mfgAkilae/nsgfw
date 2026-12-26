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

import { firstMatch } from "./first-match.js";
import { frame } from "../src/frame.js";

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
  it.each([1, 23, 137, 1021])(
    "preserves the first matching Rule across dual-stack retranslations (seed %i)",
    (seed) => {
      let state = seed;
      const pick = (size: number) => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return Math.floor((state / 2 ** 32) * size);
      };
      const web = { id: "web", ipv4: "10.1.1.4", ipv6: "fd00:1::4" };
      const db = { id: "db", ipv4: "10.1.3.4", ipv6: "fd00:3::4" };
      const zones = [
        {
          ...zone("web", "10.1.1.0/24", "strict"),
          prefixes: ["10.1.1.0/24", "fd00:1::/64"],
        },
        {
          ...zone("db", "10.1.3.0/24", "strict"),
          prefixes: ["10.1.3.0/24", "fd00:3::/64"],
        },
      ];
      const rules = Array.from({ length: 24 }, (_, index) => {
        const source = pick(2) === 0 ? "web" : "db";
        const destination = source === "web" ? "db" : "web";
        return rule(String(index + 1), {
          source: [source],
          destination: [destination],
          service: [pick(2) === 0 ? "mssql" : anyService.id],
          action: pick(2) === 0 ? "allow" : "deny",
          enabled: pick(4) !== 0,
        });
      });
      const original = translate(estate(rules, zones), inventory);
      const reordered = estate(rules.toReversed(), zones);
      const translated = translate(reordered, inventory, original);
      expect(translate(reordered, inventory, translated)).toEqual(translated);
      for (const nsg of translated) {
        const previous = target(original, nsg.zoneId);
        expect(nsg.inbound.length + nsg.outbound.length).toBeLessThanOrEqual(
          1994,
        );
        for (const direction of ["inbound", "outbound"] as const) {
          const rows = nsg[direction];
          const priorities = rows.map(({ priority }) => priority);
          expect(new Set(priorities).size).toBe(priorities.length);
          expect(priorities.every((p) => p >= 100 && p <= 4096)).toBe(true);
          const names = (entries: NsgRule[]) =>
            entries.map(({ name }) => name).sort();
          expect(names(rows)).toEqual(names(previous[direction]));
        }
      }
      for (const [source, destination] of [
        [web, db],
        [db, web],
      ] as const) {
        for (const family of ["ipv4", "ipv6"] as const) {
          for (const port of [1432, 1433, 1434]) {
            const expected = reordered.rules.find(
              (candidate) =>
                candidate.enabled &&
                candidate.source.includes(source.id) &&
                candidate.destination.includes(destination.id) &&
                (candidate.service.includes(anyService.id) || port === 1433),
            );
            const packet = {
              source: source[family],
              destination: destination[family],
              port,
            };
            for (const rows of [
              target(translated, source.id).outbound,
              target(translated, destination.id).inbound,
            ]) {
              const winner = firstMatch(rows, packet);
              expect(winner?.access).toBe(expected?.action ?? "deny");
              expect(winner?.origin).toEqual(
                expected
                  ? { kind: "rule", ruleId: expected.id }
                  : { kind: "system", element: "denyAll" },
              );
            }
          }
        }
      }
    },
  );

  it("matches the strict-source web â†’ db mssql row of worked example 5, including both directions and ports", () => {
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

  it.each(["destination-enforced", "strict"] as const)(
    "evaluates both sides of example 5 under %s egress",
    (posture) => {
      const base = estate(
        [rule("sql")],
        [zone("web", "10.1.1.0/24", posture), zone("db", "10.1.3.0/24")],
      );
      const nsgs = translate(base, inventory);
      const web = target(nsgs, "web");
      const db = target(nsgs, "db");
      const sql = { source: "10.1.1.4", destination: "10.1.3.4", port: 1433 };
      expect(firstMatch(web.outbound, sql)).toMatchObject({
        access: "allow",
        origin:
          posture === "strict" ? { ruleId: "sql" } : { element: "egressAllow" },
      });
      expect(firstMatch(db.inbound, sql)).toMatchObject({
        access: "allow",
        origin: { ruleId: "sql" },
      });
      const ssh = { ...sql, port: 22 };
      expect(firstMatch(web.outbound, ssh)?.access).toBe(
        posture === "strict" ? "deny" : "allow",
      );
      expect(firstMatch(db.inbound, ssh)?.access).toBe("deny");
      for (const destination of [
        "10.0.9.4",
        "172.31.255.255",
        "192.168.10.4",
      ]) {
        expect(firstMatch(web.outbound, { ...ssh, destination })?.access).toBe(
          posture === "strict" ? "deny" : "allow",
        );
      }
      expect(
        firstMatch(web.outbound, { ...ssh, destination: "172.32.0.1" })?.access,
      ).toBe("deny");
    },
  );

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

  it.each([
    ["Enabled", "westeurope", true],
    ["NetworkSecurityGroupEnabled", "West Europe", true],
    ["RouteTableEnabled", "westeurope", false],
    ["Disabled", "westeurope", false],
    [undefined, "westeurope", false],
    ["Enabled", undefined, false],
    ["Enabled", "West India", false],
    ["NetworkSecurityGroupEnabled", "australiacentral2", false],
    ["Enabled", "southafricawest", false],
    ["Enabled", "brazilsoutheast", false],
    ["Enabled", "usgovvirginia", false],
    ["Enabled", "usdodcentral", false],
    ["Enabled", "chinanorth3", false],
  ] as const)(
    "enforces the example 17 deny with endpoint policy %s in %s",
    (policy, region, filtered) => {
      const web = zone("web", "10.1.1.0/24");
      // The pinned subnet now has 10.1.6.0/24. The Zone record predates that change.
      const pe = zone("pe", "10.1.5.0/24");
      const facts = {
        ...inventory,
        subnets: [
          { id: web.subnetId, vnetId: web.vnetId, prefixes: web.prefixes },
          {
            id: pe.subnetId.toUpperCase(),
            vnetId: pe.vnetId,
            prefixes: ["10.1.6.0/24"],
            ...(region && { region }),
            ...(policy && { privateEndpointNetworkPolicies: policy }),
            privateEndpointIps: ["10.1.6.4"],
          },
        ],
      };
      const base = estate(
        [rule("1", { destination: ["pe"], action: "deny" })],
        [web, pe],
      );
      const packet = {
        source: "10.1.1.7",
        destination: "10.1.6.4",
        port: 1433,
      };
      const result = translate(base, facts);
      expect(firstMatch(target(result, "web").outbound, packet)).toMatchObject(
        filtered
          ? { access: "allow", priority: 4094 }
          : { access: "deny", origin: { ruleId: "1" } },
      );
      expect(firstMatch(target(result, "pe").inbound, packet)).toMatchObject({
        access: "deny",
        origin: { ruleId: "1" },
      });
      base.rules = [];
      expect(
        firstMatch(target(translate(base, facts), "web").outbound, packet),
      ).toMatchObject({ access: "allow", priority: 4094 });
    },
  );

  it("retains source enforcement for a known endpoint subnet with no per-IP facts, or an unmanaged subnet in another VNet", () => {
    const web = zone("web", "10.1.1.0/24");
    const db = zone("db", "10.1.3.0/24");
    const base = estate([rule("deny", { action: "deny" })], [web, db]);
    const packet = { source: "10.1.1.9", destination: "10.1.3.4", port: 1433 };
    for (const facts of [
      { ...inventory, privateEndpointSubnetIds: [db.subnetId.toUpperCase()] },
      {
        ...inventory,
        subnets: [
          { id: web.subnetId, vnetId: web.vnetId, prefixes: web.prefixes },
          { id: db.subnetId, vnetId: db.vnetId, prefixes: db.prefixes },
          { id: "other", vnetId: "lab", prefixes: ["10.1.3.0/25"] },
        ],
      },
    ]) {
      const result = translate(base, facts);
      expect(firstMatch(target(result, "web").outbound, packet)).toMatchObject({
        access: "deny",
        origin: { ruleId: "deny" },
      });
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

  it("resolves any, grouped Services and multiple direct Services", () => {
    const base = estate([
      rule("valid-first"),
      rule("all-destinations", { destination: [anyAddress.id] }),
    ]);
    expect(translate(base, inventory).map((nsg) => ids(nsg.inbound))).toEqual([
      ["all-destinations"],
      ["valid-first", "all-destinations"],
    ]);
    base.serviceGroups = [
      {
        kind: "serviceGroup",
        id: "group",
        name: "Services",
        members: ["mssql"],
      },
    ];
    base.rules[1] = rule("group", { service: ["group"] });
    expect(
      ids(
        target(translate(ruleBaseSchema.parse(base), inventory), "db").inbound,
      ),
    ).toEqual(["valid-first", "group"]);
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

  it.each([0, 1, 2, 3, 4, 5, 6, 7])(
    "applies each Inherited default independently per Zone (example 6, flags %i)",
    (mask) => {
      const db = zone("db", "10.1.3.0/24", "strict");
      db.settings.inheritedDefaults = {
        inboundFromVirtualNetwork: Boolean(mask & 1),
        outboundToVirtualNetwork: Boolean(mask & 2),
        outboundToInternet: Boolean(mask & 4),
      };
      const web = zone("web", "10.1.1.0/24", "strict");
      const base = estate(
        [rule("deny", { action: "deny", source: ["db"], destination: ["db"] })],
        [db, web],
      );
      const nsgs = translate(base, inventory);
      const dbNsg = target(nsgs, "db");
      const webNsg = target(nsgs, "web");
      const packet = { source: "10.1.3.4", destination: "10.1.1.4", port: 80 };
      const internet = { ...packet, destination: "203.0.113.1" };
      for (const [rows, flow, enabled, priority, element, name] of [
        [
          dbNsg.inbound,
          { ...packet, source: packet.destination, destination: packet.source },
          mask & 1,
          4090,
          "inboundFromVirtualNetwork",
          "nsgfw-inherit-in-vnet",
        ],
        [
          dbNsg.outbound,
          packet,
          mask & 2,
          4090,
          "outboundToVirtualNetwork",
          "nsgfw-inherit-out-vnet",
        ],
        [
          dbNsg.outbound,
          internet,
          mask & 4,
          4091,
          "outboundToInternet",
          "nsgfw-inherit-out-internet",
        ],
      ] as const) {
        expect(firstMatch(rows, flow)).toMatchObject(
          enabled
            ? {
                access: "allow",
                priority,
                name,
                origin: { kind: "system", element },
                source:
                  element === "outboundToInternet" ? ["*"] : ["VirtualNetwork"],
                destination: [
                  element === "outboundToInternet"
                    ? "Internet"
                    : "VirtualNetwork",
                ],
              }
            : { access: "deny", priority: 4096 },
        );
      }
      for (const rows of [dbNsg.inbound, dbNsg.outbound]) {
        const local = { ...packet, destination: "10.1.3.5" };
        expect(firstMatch(rows, local)).toMatchObject({
          access: "allow",
          priority: 4080,
        });
        expect(firstMatch(rows, { ...local, port: 1433 })).toMatchObject({
          access: "deny",
          origin: { ruleId: "deny" },
        });
      }
      expect(
        firstMatch(webNsg.outbound, {
          ...packet,
          source: packet.destination,
          destination: packet.source,
        }),
      ).toMatchObject({ access: "deny", priority: 4096 });
      expect(
        firstMatch(dbNsg.inbound, {
          ...packet,
          source: "168.63.129.16",
          destination: packet.source,
        }),
      ).toMatchObject({ access: "allow", priority: 100 });
    },
  );

  it("uses the complete example 6 frame in first-match order and keeps Application Gateway v2 outbound open", () => {
    const db = zone("db", "10.1.3.0/24");
    db.settings.inheritedDefaults = {
      inboundFromVirtualNetwork: true,
      outboundToVirtualNetwork: true,
      outboundToInternet: true,
    };
    const base = estate([], [db]);
    const result = target(translate(base, inventory), db.id);
    expect(result.inbound.map((r) => r.priority)).toEqual([
      100, 4080, 4090, 4096,
    ]);
    expect(result.outbound.map((r) => r.priority)).toEqual([
      4080, 4090, 4091, 4094, 4095, 4096,
    ]);
    const packet = { source: "10.1.3.4", destination: "10.1.9.4", port: 443 };
    expect(firstMatch(result.outbound, packet)?.priority).toBe(4090);
    expect(
      firstMatch(result.outbound, { ...packet, destination: "192.168.10.4" })
        ?.priority,
    ).toBe(4094);
    const gateway = target(
      translate(base, {
        ...inventory,
        applicationGatewayV2SubnetIds: [db.subnetId],
      }),
      db.id,
    );
    expect(gateway.outbound.map((r) => r.priority)).toEqual([4080, 4090, 4091]);
    expect(
      firstMatch(gateway.outbound, { ...packet, destination: "192.168.10.4" }),
    ).toBeUndefined();
    expect(gateway.inbound).toEqual(result.inbound);
  });

  it("emits separate IPv6 platform and intra-Zone rows for a dual-stack Zone (step 6)", () => {
    const dual = zone("dual", "10.3.1.0/24");
    dual.prefixes.push("fd00:3:0:1::/64");
    dual.settings.extraPrefixes.push("fd00:3:0:2::/64");
    const own = [...dual.prefixes, ...dual.settings.extraPrefixes];
    const fixed = frame(dual, own, false, ["fc00::/7"]);
    expect(fixed.inbound.map((r) => r.priority)).toEqual([
      100, 101, 4080, 4081, 4096,
    ]);
    const packet = {
      source: "fd00:3:0:1::4",
      destination: "fd00:3:0:2::4",
      port: 443,
    };
    expect(
      firstMatch(fixed.inbound, { ...packet, source: "fe80::1234:5678:9abc" }),
    ).toMatchObject({ name: "nsgfw-platform-lb-v6", priority: 101 });
    for (const [direction, rows] of [
      ["in", fixed.inbound],
      ["out", fixed.outbound],
    ] as const) {
      expect(firstMatch(rows, packet)).toMatchObject({
        access: "allow",
        name: `nsgfw-intrazone-${direction}-v6`,
        priority: 4081,
        source: own.slice(1),
        destination: own.slice(1),
      });
    }
    expect(
      firstMatch(fixed.outbound, { ...packet, destination: "fdff::4" }),
    ).toMatchObject({ access: "allow", priority: 4095 });
    expect(
      firstMatch(fixed.outbound, { ...packet, destination: "2001:db8::4" }),
    ).toMatchObject({ access: "deny", priority: 4096 });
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
