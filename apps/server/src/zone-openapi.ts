import { zoneSchema, type TrafficFlow, type ZoneFlows } from "@nsgfw/model";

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

export const zoneFlowsQuery = object(
  {
    direction: {
      ...string,
      enum: ["inbound", "outbound"],
      default: "inbound",
    },
    days: {
      ...string,
      enum: ["1", "7", "30"],
      default: "1",
      description: "Traffic Analytics lookback in days.",
    },
  },
  [],
);

const flow = object({
  source: string,
  destination: string,
  sourceHere: { type: "boolean" },
  destinationHere: { type: "boolean" },
  protocol: string,
  port: { type: ["integer", "null"], minimum: 0, maximum: 65535 },
  allowed: { type: "boolean" },
  count: { ...integer, minimum: 0 },
  lastSeen: { ...string, format: "date-time" },
  aclGroup: string,
  aclRule: string,
  layer: { ...nullableString, enum: ["nic", "avnm", null] },
  interfaces: array(string),
  decider: {
    oneOf: [
      object({
        kind: { const: "rule" },
        id: string,
        name: string,
        number: integer,
        emittedName: string,
      }),
      object({ kind: { const: "default" }, element: string }),
      object({ kind: { enum: ["layer", "unknown"] } }),
    ],
  },
} satisfies Record<keyof TrafficFlow | "decider", object>);

function flowStatus(status: Exclude<ZoneFlows["status"], "ready">) {
  return object({ status: { const: status } });
}

export const zoneFlowsResponses = {
  200: {
    description:
      "Traffic Analytics for the committed Zone at Viewer level. With no access to the flow table or no configured flow log, only the status is returned.",
    oneOf: [
      object({
        status: { const: "ready" },
        rows: array(flow),
        newest: { ...nullableString, format: "date-time" },
        intervals: array(integer),
        filtered: { type: "boolean" },
        truncated: { type: "boolean" },
      }),
      flowStatus("noAccess"),
      flowStatus("unconfigured"),
    ],
  },
  400: { type: "null", description: "Invalid direction or lookback window" },
  404: {
    type: "null",
    description: "Zone absent or outside the granted Scope",
  },
  409: {
    type: "null",
    description: "Zone placement changed while the query was in flight",
  },
  429: {
    ...flowStatus("busy"),
    description:
      "The Flow query is busy or the hourly no-Role request limit was reached. The no-Role response has an empty body.",
    headers: {
      "Retry-After": {
        ...integer,
        description:
          "Seconds before retrying. Flow queries return the provider delay when available, or five seconds when query slots are busy. The no-Role limit returns seconds until the next UTC hour.",
      },
    },
  },
  503: {
    ...flowStatus("unavailable"),
    description: "Traffic Analytics is unavailable",
  },
};
