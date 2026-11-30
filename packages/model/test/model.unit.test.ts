import { expect, it } from "vitest";
import {
  addressObjectSchema,
  anyAddress,
  anyService,
  defaultInternalAddressSpace,
  serviceObjectSchema,
  ruleBaseSchema,
  rulesAgainstCatalog,
  validateRuleBase,
  type AddressGroup,
  type ModelError,
  type ModelErrorCode,
  type Rule,
  type RuleBase,
  type Zone,
} from "../src/index.js";

const rule: Rule = {
  id: "r",
  name: "Allow DNS",
  source: ["clients", anyAddress.id],
  destination: ["zone"],
  service: ["dns-group", anyService.id],
  action: "allow",
  enabled: true,
  owner: { kind: "group", id: "network-team" },
  comment: "",
  ticketReference: "",
  expiryDate: "2028-02-29",
};
const zone: Zone = {
  id: "zone",
  name: "Applications",
  environmentId: "env",
  subnetId: "subnet-a",
  vnetId: "vnet",
  managedNsgId: "nsg-a",
  prefixes: ["192.0.2.0/25"],
  settings: {
    egressPosture: "strict",
    extraPrefixes: ["203.0.113.4/32"],
    inheritedDefaults: {
      inboundFromVirtualNetwork: true,
      outboundToVirtualNetwork: false,
      outboundToInternet: true,
    },
  },
};
const group = (id: string, ...members: string[]): AddressGroup => ({
  id,
  name: id,
  kind: "addressGroup",
  members,
});
const dns = {
  kind: "service",
  protocol: "udp",
  name: "DNS",
  id: "dns",
  ports: { from: 53, to: 53 },
} as const;
const base = {
  rules: [rule],
  zones: [zone],
  addresses: [
    group("clients", "nested", "zone"),
    group("nested", "host", anyAddress.id),
    {
      id: "host",
      name: "Documentation host",
      kind: "ip",
      address: "192.0.2.42",
      vnetBinding: ["vnet"],
    },
    {
      id: "block",
      name: "Documentation prefix",
      kind: "cidr",
      prefix: "198.51.100.0/24",
    },
    {
      id: "storage",
      name: "Storage",
      kind: "serviceTag",
      tag: "Storage.WestEurope",
    },
    {
      id: "external",
      name: "Unmanaged subnet",
      kind: "subnet",
      subnetId: "subnet-b",
    },
    { id: "network", name: "Virtual network", kind: "vnet", vnetId: "vnet" },
  ],
  services: [
    dns,
    {
      id: "tcp",
      name: "TCP",
      kind: "service",
      protocol: "tcp",
      ports: { from: 0, to: 65535 },
    },
    ...(["icmp", "esp", "ah"] as const).map((protocol) => ({
      id: protocol,
      name: protocol,
      kind: "service" as const,
      protocol,
    })),
  ],
  serviceGroups: [
    {
      id: "dns-group",
      name: "Name resolution",
      kind: "serviceGroup",
      members: ["dns", anyService.id],
    },
  ],
  internalAddressSpace: [...defaultInternalAddressSpace],
} satisfies RuleBase;

it("preserves rule order, address nesting, protocol ranges and independent Zone settings", () => {
  const input = {
    ...base,
    rules: [
      rule,
      {
        ...rule,
        id: "r2",
        enabled: false,
        action: "deny",
        owner: { kind: "user", id: "operator" },
      },
    ],
  };
  expect(validateRuleBase(input)).toEqual({ ok: true, data: input });
  expect(addressObjectSchema.parse(anyAddress)).toEqual(anyAddress);
  expect(serviceObjectSchema.parse(anyService)).toEqual(anyService);
  expect(serviceObjectSchema.safeParse(anyAddress).success).toBe(false);
});

it("defaults egress and Internal address space, including ULA; preserves explicit empty address space", () => {
  const input = {
    ...base,
    internalAddressSpace: undefined,
    zones: [
      { ...zone, settings: { ...zone.settings, egressPosture: undefined } },
    ],
  };
  expect(validateRuleBase(input)).toMatchObject({
    ok: true,
    data: {
      internalAddressSpace: defaultInternalAddressSpace,
      zones: [{ settings: { egressPosture: "destination-enforced" } }],
    },
  });
  expect(validateRuleBase({ ...base, internalAddressSpace: [] })).toMatchObject(
    { ok: true, data: { internalAddressSpace: [] } },
  );
});

it("preserves mixed-family Address objects, subnet prefixes and Extra prefixes", () => {
  const input = {
    ...base,
    addresses: [
      ...base.addresses,
      { kind: "cidr", id: "ula", name: "ULA", prefix: "FC00::/7" },
      { kind: "ip", id: "v6", name: "IPv6 host", address: "2001:db8::1" },
    ],
    zones: [
      {
        ...zone,
        prefixes: [...zone.prefixes, "2001:db8::/64"],
        settings: {
          ...zone.settings,
          extraPrefixes: [...zone.settings.extraPrefixes, "2001:db8:1::/64"],
        },
      },
    ],
  };
  expect(validateRuleBase(input)).toEqual({ ok: true, data: input });
});

it.each([
  ["2001:db8::/64", "extraPrefixInSubnet"],
  ["2001:DB8::1/128", "extraPrefixInSubnet"],
  ["2001:db8::1/64", "invalidPrefix"],
  ["2001:db8::/129", "invalidPrefix"],
  ["2001:::1/64", "invalidPrefix"],
])("rejects the Extra prefix %s at its index", (prefix, code) => {
  const result = validateRuleBase({
    ...base,
    zones: [
      {
        ...zone,
        prefixes: [...zone.prefixes, "2001:db8::/64"],
        settings: {
          ...zone.settings,
          extraPrefixes: ["198.51.100.0/24", prefix],
        },
      },
    ],
  });
  expect(result).toMatchObject({
    ok: false,
    errors: [
      { code, params: { path: ["zones", 0, "settings", "extraPrefixes", 1] } },
    ],
  });
});

const withRule = (overrides: Record<string, unknown>) => ({
  ...base,
  rules: [{ ...rule, ...overrides }],
});
const withZone = (overrides: Partial<Zone>) => ({
  ...base,
  zones: [
    zone,
    {
      ...zone,
      id: "zone-b",
      name: "Other",
      managedNsgId: "nsg-b",
      subnetId: "subnet-c",
      ...overrides,
    },
  ],
});
const withPorts = (from: number, to: number) => ({
  ...base,
  services: [{ ...dns, ports: { from, to } }],
});
type Case = [
  input: unknown,
  path: ModelError["params"]["path"],
  value?: string,
];
// A new public code must gain a failing input and its exact client-visible parameters here.
const cases = {
  invalidField: [
    withRule({ owner: { kind: "application", id: "test" } }),
    ["rules", 0, "owner", "kind"],
  ],
  unknownField: [withRule({ negate: true }), ["rules", 0, "negate"]],
  emptySelection: [withRule({ destination: [] }), ["rules", 0, "destination"]],
  invalidAddress: [
    {
      ...base,
      addresses: [
        { id: "host", name: "Bad", kind: "ip", address: "192.0.2.256" },
      ],
    },
    ["addresses", 0, "address"],
  ],
  invalidPrefix: [
    { ...base, internalAddressSpace: ["192.0.2.42/24"] },
    ["internalAddressSpace", 0],
  ],
  invalidDate: [
    withRule({ expiryDate: "2027-02-29" }),
    ["rules", 0, "expiryDate"],
  ],
  invalidPort: [withPorts(0, 65536), ["services", 0, "ports", "to"]],
  reversedPortRange: [withPorts(100, 99), ["services", 0, "ports", "to"]],
  extraPrefixInSubnet: [
    {
      ...base,
      zones: [
        {
          ...zone,
          settings: { ...zone.settings, extraPrefixes: ["192.0.2.42/32"] },
        },
      ],
    },
    ["zones", 0, "settings", "extraPrefixes", 0],
  ],
  duplicateId: [{ ...base, rules: [rule, rule] }, ["rules", 1, "id"], "r"],
  duplicateZoneName: [
    withZone({ name: zone.name }),
    ["zones", 1, "name"],
    zone.name,
  ],
  duplicateSubnet: [
    withZone({ subnetId: zone.subnetId.toUpperCase() }),
    ["zones", 1, "subnetId"],
    zone.subnetId,
  ],
  duplicateManagedNsg: [
    withZone({ managedNsgId: zone.managedNsgId }),
    ["zones", 1, "managedNsgId"],
    zone.managedNsgId,
  ],
  subnetIsZone: [
    {
      ...base,
      addresses: [
        {
          id: "external",
          name: "External",
          kind: "subnet",
          subnetId: zone.subnetId,
        },
      ],
    },
    ["addresses", 0, "subnetId"],
    zone.subnetId,
  ],
  unknownReference: [
    withRule({ destination: ["missing"] }),
    ["rules", 0, "destination", 0],
    "missing",
  ],
  wrongReferenceKind: [
    withRule({ source: [anyService.id] }),
    ["rules", 0, "source", 0],
    anyService.id,
  ],
  addressGroupCycle: [
    {
      ...base,
      addresses: [group("clients", "nested"), group("nested", "clients")],
    },
    ["addresses", 1, "members", 0],
    "clients",
  ],
} satisfies Record<ModelErrorCode, Case>;
for (const [code, [input, path, value]] of Object.entries(cases)) {
  it(`reports ${code} with structured parameters`, () => {
    const result = validateRuleBase(input);
    expect(result.ok).toBe(false);
    if (!result.ok)
      expect(result.errors).toContainEqual({
        code,
        params: value === undefined ? { path } : { path, value },
      });
  });
}

it.each([
  withRule({ source: [] }),
  withRule({ service: [] }),
  withRule({ service: ["zone"] }),
  withRule({ service: ["host"] }),
  withRule({ owner: { id: "", kind: "user" } }),
  withRule({ expiryDate: "2028-02-29T00:00:00Z" }),
  withRule({ name: "  " }),
  withRule({ enabled: "false" }),
  withRule({ comment: undefined }),
  withPorts(-1, 0),
  withPorts(0.5, 1),
  { ...base, addresses: [group("clients", "dns")] },
  { ...base, addresses: [group("clients", "clients")] },
  {
    ...base,
    serviceGroups: [{ ...base.serviceGroups[0], members: ["dns-group"] }],
  },
  { ...base, services: [{ ...dns, protocol: "icmp" }] },
  { ...base, addresses: [group(anyAddress.id)] },
  { ...base, services: [{ ...dns, id: "zone" }] },
  { ...base, internalAddressSpace: ["::/1.5"] },
  { ...base, internalAddressSpace: ["::/129"] },
  { ...base, zones: [{ ...zone, prefixes: ["192.0.2.0/33"] }] },
  {
    ...base,
    addresses: [
      {
        kind: "cidr",
        id: "block",
        name: "Network",
        prefix: "192.0.2.0/24",
        vnetBinding: [],
      },
    ],
  },
])("rejects invalid fields or references (%#)", (input) => {
  expect(validateRuleBase(input).ok).toBe(false);
});

it("allows shared descendants, deep acyclic groups and overlaps with another Zone", () => {
  const chain = Array.from({ length: 10000 }, (_, i) =>
    group(String(i), i === 0 ? "host" : String(i - 1)),
  );
  const input = {
    ...withZone({
      prefixes: ["203.0.113.0/24"],
      settings: { ...zone.settings, extraPrefixes: [] },
    }),
    addresses: [
      ...chain.reverse(),
      ...base.addresses,
      group("also-clients", "nested", "9999"),
    ],
  };
  expect(validateRuleBase(input).ok).toBe(true);
});

it("reports the same Rule errors with a previously parsed catalog", () => {
  const catalog = ruleBaseSchema.parse({ ...base, rules: [] });
  const prepared = rulesAgainstCatalog(catalog);
  for (const rules of [
    [rule],
    [rule, rule],
    [{ ...rule, source: ["missing"], service: ["zone"] }],
    [{ ...rule, source: [], expiryDate: "not-a-date", unknownField: true }],
    [{ ...rule, owner: { kind: "user", id: "" } }],
  ]) {
    const full = validateRuleBase({ ...base, rules });
    expect(prepared.validate(rules)).toEqual(
      full.ok ? { ok: true, data: full.data.rules } : full,
    );
  }
});
