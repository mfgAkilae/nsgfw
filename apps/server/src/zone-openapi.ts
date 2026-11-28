import { zoneSchema } from "@nsgfw/model";

const string = { type: "string" };
const integer = { type: "integer" };
const nullableString = { type: ["string", "null"] };
const nullableBool = { type: ["boolean", "null"] };
function array(items: object) {
  return { type: "array", items };
}
function object(
  properties: Record<string, object>,
  required = Object.keys(properties),
) {
  return { type: "object", required, properties };
}
const subnet = {
  id: string,
  name: string,
  vnetId: string,
  prefixes: array(string),
  reasons: array(object({ code: string, evidence: string })),
};
const observed = {
  region: string,
  nsgId: nullableString,
  privateEndpointNetworkPolicies: string,
  privateEndpointIps: array(string),
};
const optionalObservation = {
  applicationGatewayV2: { type: "boolean" },
  applicationGatewayIPConfigurationIds: array(string),
};
const managed = {
  ...subnet,
  classification: { const: "zone" },
  zoneId: string,
  zoneName: string,
};
const candidate = {
  ...subnet,
  ...observed,
  classification: { enum: ["notZone", "notOnboardable"] },
  zoneId: { type: "null" },
  zoneName: { type: "null" },
};
export const zoneRemovalResponse = object({
  token: string,
  gateway: { type: "boolean" },
  rules: array(
    object({ id: string, name: string, deleted: { type: "boolean" } }),
  ),
  groups: array(object({ id: string, name: string })),
});
export const zoneOverviewResponse = {
  description:
    "Committed Zones visible at Viewer level. Onboarding candidates require Editor access to their VNet.",
  ...array(
    object({
      environmentId: string,
      environmentName: string,
      status: { enum: ["pending", "complete", "incomplete"] },
      observedAt: nullableString,
      attemptedAt: nullableString,
      subnets: array({
        oneOf: [
          object(
            {
              ...observed,
              ...optionalObservation,
              ...managed,
              canRemove: { type: "boolean" },
            },
            Object.keys(managed),
          ),
          object({
            ...subnet,
            classification: { const: "retired" },
            canOnboard: { type: "boolean" },
            managedNsgId: string,
            zoneId: { type: "null" },
            zoneName: { type: "null" },
          }),
          object(
            { ...optionalObservation, ...candidate },
            Object.keys(candidate),
          ),
        ],
      }),
    }),
  ),
};
const portRange = object({ from: integer, to: integer });
const evaluation = array(
  object({
    name: string,
    priority: integer,
    access: { enum: ["allow", "deny"] },
    protocol: { enum: ["*", "Tcp", "Udp", "Icmp", "Esp", "Ah"] },
    source: array(string),
    destination: array(string),
    destinationPorts: { anyOf: [{ const: "*" }, portRange, array(portRange)] },
    origin: {
      oneOf: [
        object({ kind: { const: "rule" }, ruleId: string }),
        object({ kind: { enum: ["system", "azureDefault"] }, element: string }),
      ],
    },
  }),
);
const layerAddress = object({
  kind: { enum: ["prefix", "serviceTag", "networkGroup", "asg", "azure"] },
  value: string,
});
const layerRule = {
  id: string,
  name: string,
  direction: { enum: ["inbound", "outbound"] },
  priority: integer,
  action: { enum: ["Allow", "Deny", "AlwaysAllow"] },
  protocol: string,
  sources: array(layerAddress),
  destinations: array(layerAddress),
  sourcePorts: array(string),
  destinationPorts: array(string),
  defaultRule: { type: "boolean" },
};
const adminLayerRule = object(
  { ...layerRule, managerId: string, groupIds: array(string), flag: string },
  [...Object.keys(layerRule), "managerId", "groupIds"],
);
function layerRead(facts: object) {
  return {
    oneOf: [
      object({
        status: { const: "complete" },
        attemptedAt: string,
        observedAt: string,
        facts,
      }),
      object({
        status: { const: "unavailable" },
        attemptedAt: string,
        observedAt: nullableString,
      }),
      object({
        status: { const: "pending" },
        attemptedAt: { type: "null" },
        observedAt: { type: "null" },
      }),
    ],
  };
}
export const zoneRulesResponse = {
  description:
    "Viewer access to the committed Zone. Rule numbers refer to the complete published Rule base.",
  ...object({
    zone: zoneSchema.toJSONSchema({ io: "input" }),
    environment: string,
    version: integer,
    exceptions: object({
      gateway: nullableBool,
      unfilteredEndpoints: nullableBool,
    }),
    rules: array(object({ id: string, name: string, number: integer })),
    securityLayers: object({
      avnm: layerRead(array(adminLayerRule)),
      avnmApplicability: object({
        status: { enum: ["applies", "exempt", "unknown"] },
        observedAt: nullableString,
      }),
      nic: layerRead(
        object({
          interfaceCount: integer,
          groups: array(
            object({
              id: string,
              interfaceIds: array(string),
              rules: array(object(layerRule)),
            }),
          ),
        }),
      ),
    }),
    directions: {
      anyOf: [
        { type: "null" },
        object({ inbound: evaluation, outbound: evaluation }),
      ],
    },
  }),
};
