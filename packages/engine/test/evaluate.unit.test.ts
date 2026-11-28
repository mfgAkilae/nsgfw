import { anyAddress } from "@nsgfw/model";
import {
  evaluateFlow,
  createTranslationSnapshot,
  evaluateToolPaths,
  translate,
  translateDraft,
  type EvaluationRow,
  type Flow,
  type InventoryVnet,
} from "@nsgfw/engine";
import { expect, it } from "vitest";
import { packRule } from "../src/packing.js";
import { estate, inventory, packet, rule, zone } from "./evaluation-estate.js";

function run(
  base: ReturnType<typeof estate>,
  flow: Flow = packet,
  pinned = inventory,
) {
  return evaluateFlow(translate(base, pinned), flow, {
    scopes: base.zones,
    vnets: pinned.vnets,
  });
}

it("example 5: maps each actual first match to its Rule or posture for strict and destination-enforced egress", () => {
  const web = zone("web", "10.1.1.0/24");
  const db = zone("db", "10.1.3.0/24");
  for (const posture of ["destination-enforced", "strict"] as const) {
    web.settings.egressPosture = posture;
    const base = estate(
      [
        rule("SQL_A", { service: ["sql"] }),
        rule("close", { action: "deny", service: ["sql"] }),
      ],
      [web, db],
    );
    const result = run(base);
    expect(result.verdict).toBe("allow");
    expect(result.inbound?.cases).toMatchObject([
      {
        priority: 1439,
        origin: { kind: "rule", ruleId: "SQL_A" },
      },
    ]);
    expect(result.outbound?.cases).toMatchObject([
      {
        origin:
          posture === "strict"
            ? { kind: "rule", ruleId: "SQL_A" }
            : { kind: "system", element: "egressAllow" },
      },
    ]);
    expect(
      run(base, { ...packet, protocol: "udp" }).inbound?.cases[0]?.origin,
    ).toEqual({ kind: "system", element: "denyAll" });
    expect(run(base, { ...packet, port: 1434 }).verdict).toBe("deny");
    const compiled = translate(base, inventory);
    const incoming = compiled.find((n) => n.zoneId === "db")?.inbound ?? [];
    const laterDeny = incoming.find(
      (r) => r.origin.kind === "rule" && r.origin.ruleId === "close",
    );
    if (!laterDeny) throw new Error("Missing compiled deny");
    laterDeny.priority = 151;
    incoming.reverse();
    expect(
      evaluateFlow(compiled, packet, { scopes: base.zones }).inbound?.cases,
    ).toMatchObject([
      {
        name: laterDeny.name,
        priority: 151,
        access: "deny",
        origin: { kind: "rule", ruleId: "close" },
      },
    ]);
  }
});

it("example 12: a strict source denies while the remote Inherited default has both VirtualNetwork cases", () => {
  const api = zone("api", "10.2.1.0/24", "spoke2");
  api.settings.inheritedDefaults.inboundFromVirtualNetwork = true;
  const web = zone("web", "10.1.1.0/24");
  const flow = {
    ...packet,
    destination: { address: "10.2.1.4", managedNsgId: "nsg-api" },
  };
  const deployed = run(
    estate([rule("1", { action: "deny", destination: ["api"] })], [web, api]),
    flow,
  );
  expect(deployed.outbound?.cases[0]?.origin).toMatchObject({
    element: "egressAllow",
  });
  expect(deployed.inbound?.cases[0]?.origin).toMatchObject({ ruleId: "1" });
  web.settings.egressPosture = "strict";
  const result = run(estate([], [web, api]), flow);
  expect(result.verdict).toBe("deny");
  expect(result.outbound?.verdict).toBe("deny");
  expect(result.inbound).toMatchObject({
    verdict: "dependsOnTag",
    cases: [
      {
        access: "allow",
        origin: { element: "inboundFromVirtualNetwork" },
        when: [
          {
            managedNsgId: "nsg-api",
            address: "10.1.1.4",
            tag: "virtualnetwork",
          },
        ],
      },
      { access: "deny", origin: { element: "denyAll" }, when: [] },
    ],
  });
});

it("example 6: takes the platform VIP, Intra-zone and inherited defaults from the correct priority bands", () => {
  const db = zone("db", "10.1.3.0/24");
  db.settings.inheritedDefaults = {
    inboundFromVirtualNetwork: true,
    outboundToVirtualNetwork: true,
    outboundToInternet: true,
  };
  const base = estate(
    [rule("1", { source: [anyAddress.id], service: ["sql"] })],
    [db],
  );
  const inbound = (address: string, port: number) =>
    run(base, { ...packet, source: { address }, port }).inbound;
  expect(inbound("168.63.129.16", 1433)?.cases[0]).toMatchObject({
    priority: 100,
    origin: { element: "platformException" },
  });
  expect(inbound("168.63.129.17", 1433)?.cases[0]?.origin).toMatchObject({
    ruleId: "1",
  });
  expect(inbound("10.1.2.2", 22)?.cases).toMatchObject([
    { priority: 4090, when: [] },
  ]);
  const inside = run(base, {
    ...packet,
    source: { address: "10.1.3.99", managedNsgId: "NSG-DB" },
    port: 22,
  });
  for (const side of [inside.inbound, inside.outbound])
    expect(side?.cases).toMatchObject([
      { priority: 4080, origin: { element: "intraZoneDefault" } },
    ]);
  const outside = run(base, {
    ...packet,
    source: { address: "192.0.2.1" },
    destination: { address: "192.0.2.2" },
  });
  expect(outside).toEqual({
    inbound: null,
    outbound: null,
    verdict: "noVerdict",
  });
});

it("requires a connected direct whole-VNet peering with access to prove VirtualNetwork and exclude Internet", () => {
  const web = zone("web", "10.1.1.0/24");
  web.settings.egressPosture = "strict";
  web.settings.inheritedDefaults.outboundToVirtualNetwork = true;
  const base = estate(
    [rule("internet-rule", { destination: ["internet"] })],
    [web],
  );
  const edge = {
    remoteVnetId: "REMOTE",
    connected: true,
    allowVirtualNetworkAccess: true,
    coversWholeVnet: true,
  };
  const vnets = (peering: typeof edge): InventoryVnet[] => [
    { id: "SPOKE1", addressSpaces: ["10.1.0.0/16"], peerings: [peering] },
    {
      id: "remote",
      addressSpaces: ["10.2.0.0/16"],
      peerings: [{ ...edge, remoteVnetId: "third" }],
    },
    { id: "third", addressSpaces: ["10.3.0.0/16"], peerings: [] },
  ];
  const result = (address: string, peering = edge) =>
    run(
      base,
      { ...packet, destination: { address } },
      { ...inventory, vnets: vnets(peering) },
    ).outbound;
  expect(result("10.2.1.4")?.cases).toMatchObject([
    { priority: 4090, when: [] },
  ]);
  for (const bad of [
    { connected: false },
    { allowVirtualNetworkAccess: false },
    { coversWholeVnet: false },
  ])
    expect(result("10.2.1.4", { ...edge, ...bad })?.verdict).toBe(
      "dependsOnTag",
    );
  expect(result("10.3.1.4")?.verdict).toBe("dependsOnTag");
  expect(result("8.8.8.8")?.cases).toMatchObject([
    { origin: { ruleId: "internet-rule" } },
    { priority: 4090 },
    { priority: 4096 },
  ]);
});

it("evaluates the Azure defaults below an Application Gateway v2 NSG, including a Retired NSG at the explicit endpoint", () => {
  const gateway = zone("gateway", "10.1.8.0/24");
  const base = estate([], [gateway]);
  const pinned = {
    ...inventory,
    applicationGatewayV2SubnetIds: [gateway.subnetId],
  };
  const flow = {
    ...packet,
    source: { address: "10.1.8.1", managedNsgId: "nsg-gateway" },
    destination: { address: "10.1.3.4" },
  };
  expect(run(base, flow, pinned).outbound?.cases).toMatchObject([
    {
      name: "AllowVnetOutBound",
      priority: 65000,
      origin: { kind: "azureDefault" },
    },
  ]);
  const [compiled] = translate(base, pinned);
  if (!compiled) throw new Error("Missing gateway");
  const retired = {
    ...compiled,
    managedNsgId: "retired",
    outbound: [],
    inbound: compiled.inbound.filter(
      (row) =>
        row.origin.kind === "system" &&
        ["platformException", "denyAll"].includes(row.origin.element),
    ),
  };
  const facts = {
    scopes: [{ ...gateway, managedNsgId: "retired" }],
    vnets: inventory.vnets,
  };
  const result = evaluateFlow(
    [retired],
    {
      ...flow,
      source: { ...flow.source, managedNsgId: "retired" },
      destination: { address: "203.0.113.8" },
    },
    facts,
  );
  expect(result.outbound?.cases.map((c) => c.name)).toEqual([
    "AllowVnetOutBound",
    "AllowInternetOutBound",
    "DenyAllOutBound",
  ]);
  expect(
    evaluateFlow(
      [retired],
      {
        ...packet,
        source: { address: "10.1.8.4" },
        destination: { address: "10.1.8.1", managedNsgId: "retired" },
      },
      facts,
    ).inbound?.verdict,
  ).toBe("deny");
  expect(() => evaluateFlow([], packet, facts)).toThrow("Missing compiled NSG");
});

function row(
  name: string,
  priority: number,
  access: "allow" | "deny",
  extra: Partial<EvaluationRow> = {},
): EvaluationRow {
  return {
    name,
    priority,
    access,
    protocol: "*",
    destinationPorts: "*",
    source: ["*"],
    destination: ["*"],
    origin: { kind: "rule", ruleId: name },
    ...extra,
  };
}

it("uses one tag fact across repeated rows and both passes of the same NSG", () => {
  const first = row("tag-allow", 200, "allow", {
    source: ["Storage.WestEurope"],
  });
  const shadowed = row("shadowed", 300, "deny", {
    source: ["storage.westeurope"],
  });
  const nsg = {
    managedNsgId: "one",
    outbound: [first, shadowed, row("otherwise-deny", 400, "deny")],
    inbound: [{ ...shadowed }, row("otherwise-allow", 400, "allow")],
  };
  const flow = {
    ...packet,
    source: { ...packet.source, managedNsgId: "one" },
    destination: { ...packet.destination, managedNsgId: "one" },
  };
  const result = evaluateFlow([nsg], flow, { scopes: [] });
  expect(result.outbound?.cases.map((c) => c.name)).toEqual([
    "tag-allow",
    "otherwise-deny",
  ]);
  expect([
    result.outbound?.verdict,
    result.inbound?.verdict,
    result.verdict,
  ]).toEqual(["dependsOnTag", "dependsOnTag", "deny"]);
  const other = { ...nsg, managedNsgId: "two" };
  expect(
    evaluateFlow(
      [nsg, other],
      { ...flow, destination: { ...flow.destination, managedNsgId: "two" } },
      { scopes: [] },
    ).verdict,
  ).toBe("dependsOnTag");
  nsg.outbound = [first, row("otherwise-allow", 400, "allow")];
  expect(evaluateFlow([nsg], flow, { scopes: [] }).outbound).toMatchObject({
    verdict: "allow",
    cases: [{ name: "tag-allow" }, { name: "otherwise-allow" }],
  });
});

it("example 16: tests IPv4 ASG membership per endpoint and the distinct IPv6 fallback", () => {
  // The small-profile model has no ASG selector yet. Evaluate the actual
  // rows emitted by the packer for a resolved dual-stack member selection.
  const packed = packRule(
    rule("members"),
    "inbound",
    {
      any: false,
      prefixes: [],
      serviceTags: [],
      asgIds: ["/asg/web", "/asg/app"],
      fallbacks: [{ objectId: "web", prefixes: ["fd00:3::4/128"] }],
    },
    { any: true, prefixes: [], serviceTags: [] },
    [
      {
        id: "range",
        name: "range",
        kind: "service",
        protocol: "tcp",
        ports: { from: 20, to: 22 },
      },
      {
        id: "https",
        name: "https",
        kind: "service",
        protocol: "tcp",
        ports: { from: 443, to: 443 },
      },
    ],
  ).map((r, i) => ({ ...r, priority: 2100 + i }));
  const asg = packed.find((r) => r.sourcePartition[0] === "asg");
  const fallback = packed.find((r) => r.sourcePartition[0] === "fallback");
  if (!asg || !fallback)
    throw new Error("Missing ASG reference or IPv6 fallback");
  const nsg = {
    managedNsgId: "nsg-db",
    outbound: [],
    inbound: [...packed, row("deny", 4096, "deny")],
  };
  const check = (source: Flow["source"], port = 22) =>
    evaluateFlow(
      [nsg],
      {
        ...packet,
        source,
        port,
        destination: {
          ...packet.destination,
          address: source.address.includes(":")
            ? "fd00:3::8"
            : packet.destination.address,
        },
      },
      { scopes: [] },
    ).inbound?.cases[0]?.name;
  expect(check({ address: "10.1.1.4", asgIds: ["/ASG/APP"] })).toBe(asg.name);
  expect(check({ address: "10.1.1.4", asgIds: [] })).toBe("deny");
  expect(check({ address: "10.1.1.4" }, 80)).toBe("deny");
  expect(() => check({ address: "10.1.1.4" })).toThrow(
    "Missing pinned ASG membership",
  );
  expect(check({ address: "fd00:3::4" })).toBe(fallback.name);
  expect(check({ address: "fd00:3::5", asgIds: ["/asg/web"] })).toBe("deny");

  const after = createTranslationSnapshot(
    estate([], [zone("db", "10.1.3.0/24")]),
    {
      ...inventory,
      privateEndpointSubnetIds: [],
    },
  );
  const before = {
    ...after,
    nsgs: after.nsgs.map((n) => ({ ...n, inbound: [...packed, ...n.inbound] })),
  };
  const dependency = (address: string) => ({
    ...packet,
    port: 22,
    source: { address, asgIds: ["/asg/app"] },
  });
  expect(
    evaluateToolPaths(before, after, [dependency("10.1.1.4/32")]).hold,
  ).toBe("closingToolPath");
  expect(
    evaluateToolPaths(before, after, [dependency("10.1.1.4/31")]).hold,
  ).toBe("unknownToolPath");
});

it("example 11: a tag Rule lands only on its own side in each Version", () => {
  const web = zone("web", "10.1.1.0/24");
  const api = zone("api", "10.2.1.0/24", "spoke2");
  web.settings.egressPosture = api.settings.egressPosture = "strict";
  const flow = {
    ...packet,
    port: 22,
    destination: { address: "10.2.1.4", managedNsgId: "nsg-api" },
  };
  const before = run(
    estate([rule("1", { destination: ["vnet"] })], [web, api]),
    flow,
  );
  const after = run(
    estate([rule("2", { source: ["vnet"], destination: ["api"] })], [web, api]),
    flow,
  );
  expect(before.outbound?.cases).toMatchObject([
    { origin: { ruleId: "1" }, when: [{ tag: "virtualnetwork" }] },
    { origin: { element: "denyAll" } },
  ]);
  expect(before.inbound?.verdict).toBe("deny");
  expect(after.outbound?.verdict).toBe("deny");
  expect(after.inbound?.cases).toMatchObject([
    { origin: { ruleId: "2" }, when: [{ tag: "virtualnetwork" }] },
    { origin: { element: "denyAll" } },
  ]);
  expect(before.verdict).toBe("deny");
  expect(after.verdict).toBe("deny");
});

it("a private endpoint without NSG filtering cannot mask an outbound Tool path closure", () => {
  const web = zone("web", "10.1.1.0/24"),
    db = zone("db", "10.1.3.0/24");
  web.settings.egressPosture = "strict";
  const pinned = {
    ...inventory,
    subnets: [
      { id: web.subnetId, vnetId: web.vnetId, prefixes: web.prefixes },
      {
        id: db.subnetId,
        vnetId: db.vnetId,
        prefixes: db.prefixes,
        region: "eastus",
        privateEndpointNetworkPolicies: "Disabled" as const,
        privateEndpointIps: [packet.destination.address],
      },
    ],
    privateEndpointSubnetIds: [db.subnetId],
  };
  const after = createTranslationSnapshot(estate([], [web, db]), pinned);
  const before = createTranslationSnapshot(
    estate([rule("SQL")], [web, db]),
    pinned,
  );
  const deployed = {
    ...before,
    nsgs: before.nsgs.map((n) =>
      n.zoneId === db.id
        ? (after.nsgs.find((a) => a.zoneId === db.id) ?? n)
        : n,
    ),
  };
  expect(
    evaluateFlow(deployed.nsgs, packet, { scopes: [web, db] }).verdict,
  ).toBe("deny");
  expect(evaluateToolPaths(deployed, after, [packet])).toMatchObject({
    hold: "closingToolPath",
    results: [{ before: "allow", after: "deny" }],
  });
  for (const missing of [
    {
      ...inventory,
      subnets: [
        {
          id: web.subnetId,
          vnetId: web.vnetId,
          prefixes: web.prefixes,
          privateEndpointIps: [],
        },
      ],
    },
    {
      ...inventory,
      privateEndpointSubnetIds: [],
      outsideZonePrefixes: [packet.destination.address + "/32"],
    },
  ]) {
    const result = evaluateToolPaths(
      { ...deployed, inventory: missing },
      { ...after, inventory: missing },
      [packet],
    );
    expect(result).toMatchObject({
      hold: "unknownToolPath",
      results: [{ before: "unknown", after: "deny", status: "unverifiable" }],
    });
  }
  expect(
    evaluateToolPaths(
      { ...deployed, inventory: { ...pinned, subnets: [] } },
      after,
      [packet],
    ).hold,
  ).toBe("unknownToolPath");
});

it("finds a single closing IPv6 host even when a different host opens in the same large prefix", () => {
  const db = zone("db", "fd00:3::/64");
  const oldHost = "2001:db8:1234:5678::beef",
    newHost = "2001:db8::1";
  const snapshot = (address: string) => {
    const base = estate([], [db]);
    base.rules.push(rule("access", { source: ["client"] }));
    base.addresses.push({ kind: "ip", id: "client", name: "Client", address });
    return createTranslationSnapshot(base, {
      ...inventory,
      privateEndpointSubnetIds: [],
    });
  };
  const before = snapshot(oldHost),
    after = snapshot(newHost);
  const path = {
    ...packet,
    source: { address: "2001:db8::/32" },
    destination: { address: "fd00:3::12", managedNsgId: "nsg-db" },
  };
  expect(evaluateToolPaths(before, after, [path])).toMatchObject({
    hold: "closingToolPath",
    results: [
      {
        path,
        before: "mixed",
        after: "mixed",
        status: "closing",
        closingSource: oldHost,
      },
    ],
  });
  expect(evaluateToolPaths(before, before, [path])).toMatchObject({
    hold: null,
    results: [{ path, before: "mixed", after: "mixed", status: "safe" }],
  });
  const single = { ...path, source: { address: oldHost + "/128" } };
  expect(evaluateToolPaths(before, after, [single])).toMatchObject({
    hold: "closingToolPath",
    results: [{ path: single, before: "allow", after: "deny" }],
  });
  const fragmented = {
    ...before,
    nsgs: before.nsgs.map((n) => ({
      ...n,
      inbound: n.inbound.map((row) =>
        row.origin.kind === "rule"
          ? {
              ...row,
              source: Array.from(
                { length: 256 },
                (_, i) => "2001:db8::" + (2 * i + 1).toString(16),
              ),
            }
          : row,
      ),
    })),
  };
  expect(evaluateToolPaths(fragmented, after, [path])).toMatchObject({
    hold: "unknownToolPath",
    results: [{ status: "unverifiable", before: "unknown", after: "unknown" }],
  });
});

it("recognizes closure by a Retired NSG that remains associated after removing its Zone", () => {
  const baseline = estate(
    [rule("dependency", { source: [anyAddress.id] })],
    [zone("db", "10.1.3.0/24")],
  );
  const before = createTranslationSnapshot(baseline, {
    ...inventory,
    privateEndpointSubnetIds: [],
  });
  const { snapshot: retired } = translateDraft({
    baseline,
    candidate: { ...baseline, zones: [], rules: [] },
    stored: before,
    edits: [],
  });
  const path = { ...packet, source: { address: "192.0.2.16/28" } };
  expect(evaluateToolPaths(before, retired, [path])).toMatchObject({
    hold: "closingToolPath",
    results: [{ before: "allow", after: "deny" }],
  });
  expect(evaluateToolPaths(retired, retired, [path])).toMatchObject({
    hold: null,
    results: [{ before: "deny", after: "deny" }],
  });
});
