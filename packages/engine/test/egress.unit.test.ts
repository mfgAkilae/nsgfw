import { defaultInternalAddressSpace, zoneSchema } from "@nsgfw/model";
import { expect, it } from "vitest";
import { effectiveOutbound, prepareEgress } from "../src/egress.js";
import { frame } from "../src/frame.js";
import type { PlacementInventory, RulePlacement } from "../src/index.js";
import { firstMatch } from "./first-match.js";

const empty: PlacementInventory = {
  applicationGatewayV2SubnetIds: [],
  outsideZonePrefixes: [],
};
const web = zone("web", "10.1.1.0/24");
const app = zone("app", "10.1.2.0/24");
const db = zone("db", "10.1.3.0/24");

function zone(id: string, prefix: string) {
  return zoneSchema.parse({
    id,
    name: id,
    managedNsgId: "nsg-" + id,
    environmentId: "example",
    vnetId: "spoke1",
    subnetId: id,
    prefixes: [prefix],
    settings: {
      extraPrefixes: [],
      inheritedDefaults: {
        inboundFromVirtualNetwork: false,
        outboundToVirtualNetwork: false,
        outboundToInternet: false,
      },
    },
  });
}

function row(
  ruleId: string,
  access: "allow" | "deny",
  destination: readonly string[],
  overrides: Partial<RulePlacement> = {},
): RulePlacement {
  return {
    origin: { kind: "rule", ruleId },
    access,
    source: web.prefixes,
    destination,
    protocol: "Tcp",
    sourcePorts: "*",
    destinationPorts: { from: 445, to: 445 },
    ...overrides,
  };
}

it("retains exactly the two outbound rows of example 5 and preserves SMB first match at both ends", () => {
  const allowDb = row("1", "allow", db.prefixes);
  const denyApp = row("2", "deny", app.prefixes);
  const denyNet = row("3", "deny", ["10.0.0.0/8"]);
  const placements = [
    { zone: web, prefixes: web.prefixes, inbound: [denyNet], vm: "10.1.1.5" },
    {
      zone: app,
      prefixes: app.prefixes,
      inbound: [denyApp, denyNet],
      vm: "10.1.2.4",
    },
    {
      zone: db,
      prefixes: db.prefixes,
      inbound: [allowDb, denyNet],
      vm: "10.1.3.4",
    },
  ];
  const facts = prepareEgress(defaultInternalAddressSpace, placements, empty);
  const kept = effectiveOutbound(
    [allowDb, denyApp, denyNet],
    web,
    false,
    facts,
  );
  expect(kept).toEqual([allowDb, denyNet]);
  const outbound = [
    ...kept,
    ...frame(web, web.prefixes, false, defaultInternalAddressSpace).outbound,
  ];
  for (const [destination, verdict] of [
    ["10.1.3.4", "allow"],
    ["10.1.2.4", "deny"],
    ["10.0.9.4", "deny"],
  ] as const) {
    const packet = { source: "10.1.1.4", destination, port: 445 };
    expect(firstMatch(outbound, packet)?.access).toBe(verdict);
  }
  for (const target of placements) {
    const packet = { source: "10.1.1.4", destination: target.vm, port: 445 };
    expect(firstMatch(target.inbound, packet)?.access).toBe(
      target.zone === db ? "allow" : "deny",
    );
  }
});

it("checks each packed destination separately and considers wildcard/tag, protocol, both address sides and disjoint port ranges", () => {
  const internal = row("1", "allow", db.prefixes);
  const tag = row("1", "allow", ["Storage.WestEurope"]);
  const wildcard = row("any", "deny", ["*"], {
    source: ["*"],
    protocol: "*",
    destinationPorts: "*",
  });
  const facts = prepareEgress(
    defaultInternalAddressSpace,
    [{ zone: db, prefixes: db.prefixes, inbound: [] }],
    empty,
  );
  expect(effectiveOutbound([internal, tag], web, false, facts)).toEqual([tag]);
  expect(
    effectiveOutbound([internal, tag, wildcard], web, false, facts),
  ).toEqual([internal, tag, wildcard]);
  expect(effectiveOutbound([wildcard, internal], web, false, facts)).toEqual([
    wildcard,
  ]);

  const lower = {
    ...row("2", "deny", ["VirtualNetwork"], { source: ["10.1.1.4"] }),
    destinationPorts: [
      { from: 80, to: 83 },
      { from: 440, to: 445 },
    ],
  };
  const sourceMiss = { ...internal, source: ["10.1.1.5"] };
  const sourceTag = { ...internal, source: ["AzureCloud"] };
  const protocolMiss = { ...internal, protocol: "Udp" as const };
  const portGap = { ...internal, destinationPorts: { from: 84, to: 439 } };
  const kept = effectiveOutbound(
    [sourceMiss, sourceTag, protocolMiss, portGap, internal, lower],
    web,
    false,
    facts,
  );
  expect(kept).toEqual([sourceTag, internal, lower]);
  expect(kept[1]).toBe(internal);
});

it("requires the same inbound deny on every part of every overlapping Zone, including repeated addresses and Extra prefixes", () => {
  const bound = zone("bound", "10.1.2.0/25");
  const other = zone("other", "10.1.9.0/24");
  other.vnetId = "lab";
  other.settings.extraPrefixes = ["10.1.2.0/24"];
  const deny = row("bound-deny", "deny", ["10.1.2.0/24"]);
  function retained(inbound: RulePlacement[]) {
    const facts = prepareEgress(
      defaultInternalAddressSpace,
      [
        { zone: bound, prefixes: bound.prefixes, inbound: [deny] },
        {
          zone: other,
          prefixes: [...other.prefixes, ...other.settings.extraPrefixes],
          inbound,
        },
      ],
      empty,
    );
    return effectiveOutbound([deny], web, false, facts);
  }
  expect(retained([])).toEqual([deny]);
  expect(retained([row("unrelated", "deny", deny.destination)])).toEqual([
    deny,
  ]);
  expect(retained([row("bound-deny", "deny", ["10.1.2.128/25"])])).toEqual([
    deny,
  ]);
  expect(
    retained([row("bound-deny", "deny", ["10.1.2.0/25", "10.1.2.128/25"])]),
  ).toEqual([]);
});

it("checks unfiltered endpoint IPs individually and never elides a deny on the strength of an opaque destination", () => {
  const denySubnet = row("1", "deny", db.prefixes);
  const dbPlacements = [
    { zone: db, prefixes: db.prefixes, inbound: [denySubnet] },
  ];
  const facts = prepareEgress(defaultInternalAddressSpace, dbPlacements, {
    ...empty,
    subnets: [
      {
        id: db.subnetId,
        vnetId: db.vnetId,
        prefixes: db.prefixes,
        region: "westeurope",
        privateEndpointNetworkPolicies: "Disabled",
        privateEndpointIps: ["10.1.3.4", "10.1.3.7"],
      },
    ],
  });
  const vm = { ...denySubnet, destination: ["10.1.3.5"] };
  const pe = { ...denySubnet, destination: ["10.1.3.7"] };
  const opaque = { ...denySubnet, destination: ["Internet"] };
  expect(effectiveOutbound([vm, pe, opaque], web, false, facts)).toEqual([
    pe,
    opaque,
  ]);
});
