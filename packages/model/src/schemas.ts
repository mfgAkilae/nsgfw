import ipaddr from "ipaddr.js";
import { z } from "zod";
import { networkAddress, parseCidr } from "./ip-literal.js";
import { cidrv6, ipv6 } from "./ipv6-pattern.js";

// Keep identity comparisons exact. Never silently change an ID on input.
const label = z
  .string()
  .min(1)
  .refine((s) => s.trim() === s);
const named = { id: label, name: label };
const refs = z.array(label);
const requiredRefs = refs.min(1);
const vnetBinding = requiredRefs.optional();

export const anyAddress = Object.freeze({
  kind: "anyAddress",
  id: "builtin:any-address",
  name: "any",
} as const);
export const anyService = Object.freeze({
  kind: "anyService",
  id: "builtin:any-service",
  name: "any",
} as const);

const port = z.int().min(0).max(65535);
export const portRangeSchema = z
  .strictObject({ from: port, to: port })
  .refine((range) => range.from <= range.to, {
    params: { modelCode: "reversedPortRange" },
    path: ["to"],
  });

function networkAligned(prefix: string): boolean {
  if (!ipaddr.isValidCIDR(prefix)) return false;
  const [address] = parseCidr(prefix);
  return address.toString() === networkAddress(prefix).toString();
}
export const networkPrefix = z
  .union([z.cidrv4(), cidrv6()])
  .refine(networkAligned, { params: { modelCode: "invalidPrefix" } });

const ip = z.strictObject({
  ...named,
  kind: z.literal("ip"),
  address: z.union([z.ipv4(), ipv6()]),
  vnetBinding,
});
const cidr = z.strictObject({
  ...named,
  kind: z.literal("cidr"),
  prefix: networkPrefix,
  vnetBinding,
});
const serviceTag = z.strictObject({
  ...named,
  kind: z.literal("serviceTag"),
  tag: z.string().regex(/^[A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z0-9]+)*$/),
});
const subnet = z.strictObject({
  ...named,
  kind: z.literal("subnet"),
  subnetId: label,
});
export const workloadSchema = z.strictObject({
  id: label,
  kind: z.enum(["nic", "privateEndpoint"]),
  name: label,
  environmentId: label,
  vnetId: label,
  vmId: label.optional(),
  addresses: z
    .array(
      z.strictObject({
        subnetId: label,
        address: z.union([z.ipv4(), ipv6()]),
      }),
    )
    .nonempty(),
  managedAsgId: label.optional(),
  existingIpv4Asgs: z.int().nonnegative().optional(),
  /** The Managed ASG existed before and was adopted in place (ADR 0006). */
  adoptedInPlace: z.literal(true).optional(),
});
export type Workload = z.infer<typeof workloadSchema>;
// Absent means off, so Objects stored before the switch keep their value.
const adoptMemberChanges = z.literal(true).optional();
const managedAsg = z.strictObject({
  ...named,
  kind: z.literal("managedAsg"),
  workloads: z.array(workloadSchema),
  adoptMemberChanges,
});
// The OpenAPI document publishes this pattern, and JSON Schema patterns carry
// no regex flags. Spell out both cases instead of using /i.
const anyCase = (word: string) =>
  word.replace(/[a-z]/gi, (c) => `[${c.toLowerCase()}${c.toUpperCase()}]`);
const asgIdPattern = new RegExp(
  `^/${anyCase("subscriptions")}/[0-9a-fA-F-]{36}/${anyCase("resourceGroups")}/[^/]+/${anyCase("providers")}/${anyCase("Microsoft")}\\.${anyCase("Network")}/${anyCase("applicationSecurityGroups")}/[^/]+$`,
);
const externalAsg = z.strictObject({
  ...named,
  kind: z.literal("externalAsg"),
  asgId: label.regex(asgIdPattern),
  adoptMemberChanges,
});
const vnet = z.strictObject({
  ...named,
  kind: z.literal("vnet"),
  vnetId: label,
});
export const addressGroupSchema = z.strictObject({
  ...named,
  kind: z.literal("addressGroup"),
  members: refs,
});
const storedAddressSchema = z.discriminatedUnion("kind", [
  ip,
  cidr,
  serviceTag,
  externalAsg,
  managedAsg,
  subnet,
  vnet,
  addressGroupSchema,
]);

// Portless protocols have no port field. Equal endpoints represent one port.
const storedServiceSchema = z.discriminatedUnion("protocol", [
  z.strictObject({
    ...named,
    kind: z.literal("service"),
    protocol: z.enum(["tcp", "udp"]),
    ports: portRangeSchema,
  }),
  z.strictObject({
    ...named,
    kind: z.literal("service"),
    protocol: z.enum(["icmp", "esp", "ah"]),
  }),
]);
function builtinSchema<
  const Kind extends string,
  const Id extends string,
>(object: { kind: Kind; id: Id }) {
  return z.strictObject({
    kind: z.literal(object.kind),
    id: z.literal(object.id),
    name: z.literal("any"),
  });
}
export const addressObjectSchema = z.discriminatedUnion("kind", [
  storedAddressSchema,
  builtinSchema(anyAddress),
]);
export const serviceObjectSchema = z.union([
  storedServiceSchema,
  builtinSchema(anyService),
]);
export const serviceGroupSchema = z.strictObject({
  ...named,
  kind: z.literal("serviceGroup"),
  members: refs,
});

export const zoneSettingsSchema = z.strictObject({
  egressPosture: z
    .enum(["destination-enforced", "strict"])
    .default("destination-enforced"),
  extraPrefixes: z.array(networkPrefix),
  inheritedDefaults: z.strictObject({
    inboundFromVirtualNetwork: z.boolean(),
    outboundToVirtualNetwork: z.boolean(),
    outboundToInternet: z.boolean(),
  }),
});
export const zoneSchema = z
  .strictObject({
    ...named,
    environmentId: label,
    vnetId: label,
    subnetId: label,
    managedNsgId: label,
    prefixes: z.array(networkPrefix).min(1),
    settings: zoneSettingsSchema,
  })
  .transform((zone, context) => {
    const subnetPrefixes = zone.prefixes.map(parseCidr);
    zone.settings.extraPrefixes.forEach((prefix, index) => {
      const [address, bits] = parseCidr(prefix);
      if (
        subnetPrefixes.some(
          ([subnet, length]) =>
            address.kind() === subnet.kind() &&
            bits >= length &&
            address.match(subnet, length),
        )
      ) {
        context.addIssue({
          code: "custom",
          params: { modelCode: "extraPrefixInSubnet" },
          path: ["settings", "extraPrefixes", index],
        });
      }
    });
    return zone;
  });

export const ruleSchema = z.strictObject({
  ...named,
  source: requiredRefs,
  destination: requiredRefs,
  service: requiredRefs,
  action: z.enum(["allow", "deny"]),
  enabled: z.boolean(),
  comment: z.string(),
  ticketReference: z.string(),
  owner: z.strictObject({ kind: z.enum(["user", "group"]), id: label }),
  expiryDate: z.iso.date().optional(),
});

export const defaultInternalAddressSpace = Object.freeze([
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "fc00::/7",
] as const);
export const ruleBaseFields = z.strictObject({
  rules: z.array(ruleSchema),
  zones: z.array(zoneSchema),
  addresses: z.array(storedAddressSchema),
  services: z.array(storedServiceSchema),
  serviceGroups: z.array(serviceGroupSchema),
  internalAddressSpace: z
    .array(networkPrefix)
    .default(() => [...defaultInternalAddressSpace]),
});

export type Rule = z.infer<typeof ruleSchema>;
export type Zone = z.infer<typeof zoneSchema>;
export type ZoneSettings = z.infer<typeof zoneSettingsSchema>;
export type AddressGroup = z.infer<typeof addressGroupSchema>;
export type AddressObject = z.infer<typeof addressObjectSchema>;
export type ServiceObject = z.infer<typeof serviceObjectSchema>;
export type ServiceGroup = z.infer<typeof serviceGroupSchema>;
export type RuleBase = z.infer<typeof ruleBaseFields>;
