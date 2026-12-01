import { isDeepStrictEqual } from "node:util";
import ipaddr from "ipaddr.js";
import { expect, it, vi } from "vitest";
import {
  anyAddress,
  anyService,
  ruleBaseSchema,
  validateRuleBase,
  validateRuleBaseReusingFrozenZones,
  zoneSchema,
  type Zone,
} from "../src/index.js";
import { parseCidr } from "../src/ip-literal.js";

function random(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x80000000;
  };
}

it("parses CIDR prefixes as ipaddr.parseCIDR does", () => {
  const original = (value: string) =>
    ipaddr.parseCIDR(/^::\d+\./.test(value) ? "0" + value : value);
  const outcome = (parse: () => [ipaddr.IPv4 | ipaddr.IPv6, number]) => {
    try {
      const [address, bits] = parse();
      return [address.kind(), address.toNormalizedString(), bits];
    } catch (error) {
      return (error as Error).message;
    }
  };
  const next = random(222);
  const octet = () => String(Math.floor(next() * 300));
  const corpus = [
    "10.0.0.0/8",
    "0.0.0.0/0",
    "255.255.255.255/32",
    "10.0.0.0/33",
    "10.0.0.0/-1",
    "10.0.0.0/08",
    "10.0.0.0",
    "10.0.0/24",
    "10/8",
    "4294967295/32",
    "0x0a.0.0.0/8",
    "010.0.0.0/8",
    " 10.0.0.0/8",
    "10.0.0.0/8 ",
    "10.0.0.0/8/8",
    "abc/12",
    "",
    "/",
    "fc00::/7",
    "::/0",
    "::1/128",
    "::1.2.3.4/120",
    "::ffff:1.2.3.4/96",
    "64:ff9b::192.0.2.1/96",
    "fe80::1%eth0/64",
    "2001:db8::/129",
    "2001:db8:::/64",
    "1.2.3.4:5/32",
    ...Array.from(
      { length: 500 },
      () =>
        [octet(), octet(), octet(), octet()].join(".") +
        "/" +
        String(Math.floor(next() * 36)),
    ),
  ];
  for (const value of corpus)
    expect(
      outcome(() => parseCidr(value)),
      value,
    ).toEqual(outcome(() => original(value)));
});

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

const zones: Zone[] = Array.from({ length: 40 }, (_, i) => ({
  id: "zone-" + String(i),
  name: "Zone " + String(i),
  environmentId: "env",
  subnetId: "subnet-" + String(i),
  vnetId: "vnet-" + String(i % 3),
  managedNsgId: "nsg-" + String(i),
  prefixes:
    i % 7 === 0
      ? ["fd00:" + String(i) + "::/64", "10." + String(i) + ".0.0/24"]
      : ["10." + String(i) + ".0.0/24"],
  settings: {
    egressPosture: i % 2 ? "strict" : "destination-enforced",
    extraPrefixes: i % 5 === 0 ? ["192.0.2." + String(i) + "/32"] : [],
    inheritedDefaults: {
      inboundFromVirtualNetwork: true,
      outboundToVirtualNetwork: i % 2 === 0,
      outboundToInternet: false,
    },
  },
})).map(deepFreeze);

it("validates as validateRuleBase when every Zone is frozen and parses unchanged", () => {
  for (const zone of zones)
    expect(isDeepStrictEqual(zoneSchema.parse(zone), zone)).toBe(true);
  const next = random(209);
  const pick = <T>(values: readonly T[]) =>
    values[Math.floor(next() * values.length)] as T;
  const ids = [
    ...zones.map((z) => z.id),
    "host",
    "block",
    "tier",
    "group",
    "missing",
    anyAddress.id,
  ];
  const workload = () => ({
    id: "nic-" + String(Math.floor(next() * 5)),
    kind: pick(["nic", "privateEndpoint", "vm"]),
    name: "nic",
    environmentId: "env",
    vnetId: "vnet-0",
    addresses: pick([
      [],
      [{ subnetId: "subnet-1", address: "10.1.0.4" }],
      [{ subnetId: "subnet-1", address: "fd00:7::4" }],
      [{ subnetId: "subnet-1", address: "10.1.0.400" }],
    ]),
  });
  const address = () =>
    pick([
      () => ({
        id: pick(["host", "zone-3", "block"]),
        name: pick(["Host", "Zone 4", "Block"]),
        kind: "ip",
        address: pick(["192.0.2.42", "fd00::1", "192.0.2.420"]),
        vnetBinding: pick([[], ["vnet-0"]]),
      }),
      () => ({
        id: "block",
        name: "Block",
        kind: "cidr",
        prefix: pick(["198.51.100.0/24", "198.51.100.1/24", "fd00::/8"]),
        vnetBinding: [],
      }),
      () => ({
        id: "tier",
        name: pick(["Tier", "Zone 5"]),
        kind: "managedAsg",
        workloads: Array.from({ length: Math.floor(next() * 3) }, workload),
      }),
      () => ({
        id: "group",
        name: "Group",
        kind: "addressGroup",
        members: Array.from({ length: Math.floor(next() * 4) }, () =>
          pick(ids),
        ),
      }),
      () => ({ id: "odd", name: "Odd", kind: "ip", address: "192.0.2.1" }),
      () => ({ id: "extra", name: "Extra", kind: "subnet", extra: true }),
    ])();
  const rule = (i: number) => ({
    id: "rule-" + String(i),
    name: pick(["Rule", "Rule " + String(i)]),
    source: [pick(ids)],
    destination: pick([[pick(ids)], []]),
    service: [anyService.id],
    action: "allow",
    enabled: true,
    owner: { kind: "group", id: "network-team" },
    comment: "",
    ticketReference: "",
  });
  let valid = 0,
    invalid = 0;
  for (let i = 0; i < 400; i++) {
    const input = {
      rules: Array.from({ length: Math.floor(next() * 4) }, (_, j) => rule(j)),
      zones,
      addresses: Array.from({ length: Math.floor(next() * 5) }, address),
      services: [],
      serviceGroups: [],
      ...(next() < 0.1 && { internalAddressSpace: ["10.0.0.0/7"] }),
      ...(next() < 0.05 && { unexpected: true }),
    };
    const expected = validateRuleBase(input);
    const full = vi.spyOn(ruleBaseSchema, "safeParse");
    try {
      expect(validateRuleBaseReusingFrozenZones(input)).toStrictEqual(expected);
      expect(full).not.toHaveBeenCalled();
    } finally {
      full.mockRestore();
    }
    if (expected.ok) valid++;
    else invalid++;
  }
  expect(valid).toBeGreaterThan(20);
  expect(invalid).toBeGreaterThan(20);
});

it("parses Zones that are writable, invalid or changed by zoneSchema", () => {
  const [one, two, three] = zones.slice(1) as [Zone, Zone, Zone];
  const extras = [
    { ...one, id: "writable", name: "Writable" },
    { ...two, id: "misaligned", name: "M", prefixes: ["10.2.0.1/24"] },
    {
      ...three,
      id: "defaulted",
      name: "Defaulted",
      settings: { ...three.settings, egressPosture: undefined },
    },
  ].map((zone, i) => (i ? deepFreeze(structuredClone(zone)) : zone));
  for (const extra of extras) {
    const input = {
      rules: [],
      zones: [...zones, extra],
      addresses: [],
      services: [],
      serviceGroups: [],
    };
    const expected = validateRuleBase(input);
    const full = vi.spyOn(ruleBaseSchema, "safeParse");
    try {
      // The second call reads the remembered result of the frozen Zone.
      for (let i = 0; i < 2; i++)
        expect(validateRuleBaseReusingFrozenZones(input)).toStrictEqual(
          expected,
        );
      expect(full).toHaveBeenCalledTimes(2);
    } finally {
      full.mockRestore();
    }
  }
});
