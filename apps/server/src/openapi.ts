import { adminToolPathsSchema, ruleBaseSchema } from "@nsgfw/model";
import {
  environmentInput,
  flushConnectionInput,
} from "@nsgfw/model/environments";
import swagger from "@fastify/swagger";
import type { FastifyInstance } from "fastify";
import {
  zoneFlowsQuery,
  zoneFlowsResponses,
  zoneOverviewResponse,
  zoneRemovalResponse,
  zoneRulesResponse,
} from "./zone-openapi.js";
import { browserOnly } from "./api-principal.js";

const empty = (description: string) => ({ type: "null", description });
const strings = { type: "array", items: { type: "string" } };
const choices = {
  type: "array",
  items: {
    type: "object",
    required: ["id", "name"],
    properties: { id: { type: "string" }, name: { type: "string" } },
  },
};
const model = ruleBaseSchema.shape;
const workspaceFields = {
  token: {
    type: "string",
    description:
      "Opaque edit token for the current workspace. Send the latest value with each change.",
  },
  authorId: { type: "string" },
  ruleNumbers: { type: "object", additionalProperties: { type: "integer" } },
  folders: {
    type: "array",
    items: {
      type: "object",
      required: ["id", "name", "position"],
      properties: {
        id: { type: "string" },
        name: { type: "string" },
        position: { type: "integer" },
      },
    },
  },
  ruleFolders: { type: "object", additionalProperties: { type: "string" } },
  closedFolders: strings,
  totalRules: { type: "integer" },
  scoped: { type: "boolean" },
  throughChangeSet: strings,
  zoneNames: choices,
  rules: model.rules.toJSONSchema(),
  // The Zone transform checks Extra prefixes and returns the same wire object.
  zones: model.zones.toJSONSchema({ io: "input" }),
  objects: {
    type: "array",
    items: {
      anyOf: [
        model.addresses.element.toJSONSchema(),
        model.services.element.toJSONSchema(),
        model.serviceGroups.element.toJSONSchema(),
      ],
    },
  },
  serviceTags: strings,
  addresses: choices,
  services: choices,
  changeSet: {
    anyOf: [
      { type: "null" },
      {
        type: "object",
        required: [
          "id",
          "revision",
          "baseVersion",
          "changedRuleIds",
          "changedObjectIds",
        ],
        properties: {
          id: { type: "string", format: "uuid" },
          revision: { type: "integer" },
          baseVersion: { type: "integer" },
          changedRuleIds: strings,
          changedObjectIds: strings,
        },
      },
    ],
  },
};
const deniedResponses = {
  401: empty("Authentication required or access token invalid"),
  403: empty("Role or browser Session required"),
  429: {
    ...empty("Hourly no-Role request limit reached"),
    headers: {
      "Retry-After": {
        description: "Seconds until the next UTC hour",
        type: "integer",
      },
    },
  },
};
function successResponses(url: string, method: string) {
  if (
    url === "/api/rule-base" ||
    url === "/api/rules/:id" ||
    url === "/api/rules/actions" ||
    url === "/api/folders/actions" ||
    url === "/api/folders/view" ||
    url === "/api/objects/:collection/:id"
  ) {
    return {
      200: {
        description: "Current Rule workspace",
        type: "object",
        required: Object.keys(workspaceFields),
        properties: workspaceFields,
      },
    };
  }
  if (url === "/api/versions" && method === "POST") {
    const version = {
      type: "object",
      required: ["number"],
      properties: { number: { type: "integer" } },
    };
    return {
      200: { ...version, description: "Previously published Version" },
      201: { ...version, description: "Published Version" },
      409: { description: "The draft, schedule or pre-check changed" },
    };
  }
  if (url === "/api/versions/schedule")
    return {
      202: {
        description: "Scheduled Commit accepted",
        type: "object",
        required: ["reason"],
        properties: { reason: { const: "scheduled" } },
      },
      409: { description: "The draft or schedule changed" },
    };
  if (url === "/api/change-sets/:id/schedule/:schedule")
    return {
      204: empty("Schedule cancelled or already absent"),
      409: empty("Schedule replaced or Recovery active"),
    };
  if (url === "/api/change-sets/schedule-notices")
    return {
      200: {
        description: "Scheduled Commit failures addressed to this principal",
        type: "array",
        items: {
          type: "object",
          required: ["setId", "reason", "at"],
          properties: {
            setId: { type: "string", format: "uuid" },
            reason: { type: "string" },
            detail: {
              type: "string",
              nullable: true,
              description:
                "The root modules for terraformConfirmationChanged and terraformConfirmationForbidden, else null",
            },
            at: { type: "string" },
          },
        },
      },
    };
  if (url === "/api/instance/recovery") {
    if (method === "POST")
      return {
        204: empty("Recovery mode activated"),
        428: { description: "Fresh browser sign-in required" },
      };
    return {
      200: {
        description: "Instance Recovery status",
        type: "object",
        required: ["mode", "since", "reason", "checkedAt"],
        properties: {
          mode: { enum: ["normal", "checking", "recovery"] },
          checkComplete: { type: "boolean" },
          identityDecisionRequired: { type: "boolean" },
          since: { type: "string", format: "date-time", nullable: true },
          reason: { type: "string", nullable: true },
          checkedAt: { type: "string", format: "date-time", nullable: true },
        },
      },
    };
  }
  if (url === "/api/zones") return { 200: zoneOverviewResponse };
  if (url === "/api/zones/:id/removal") {
    const absent = empty("Zone or Environment absent");
    if (method === "GET") {
      return {
        200: zoneRemovalResponse,
        404: absent,
        409: empty("Draft needs Rebase or already contains a Zone edit"),
      };
    }
    return {
      204: empty("Zone removal staged"),
      404: absent,
      409: {
        description: "Draft or proposal changed, or Rebase conflicts remain",
        anyOf: [
          { type: "null" },
          {
            type: "object",
            required: ["reason"],
            properties: { reason: { const: "unresolvedConflicts" } },
          },
        ],
      },
      422: {
        description: "Reference cleanup or Rule validation required",
        oneOf: [
          zoneRemovalResponse,
          {
            type: "object",
            required: ["reason", "id"],
            properties: {
              reason: { const: "pastExpiry" },
              id: { type: "string" },
            },
          },
        ],
      },
    };
  }
  if (url === "/api/zones/:id/rules")
    return {
      200: zoneRulesResponse,
      404: empty("Zone absent or outside the granted Scope"),
    };
  if (url === "/api/audit-log/export")
    return {
      200: {
        description: "Instance Viewer or higher. One audit entry per line.",
        content: { "application/x-ndjson": { schema: { type: "string" } } },
        headers: Object.fromEntries(
          ["X-Audit-Through", "X-Audit-Next", "X-Audit-Has-More"].map((h) => [
            h,
            { type: "string" },
          ]),
        ),
      },
      409: empty("Cursor hash or snapshot conflict"),
    };
  if (url === "/api/audit-log/verify")
    return {
      202: {
        ...empty("Verification queued"),
        headers: { Location: { type: "string" } },
      },
    };
  if (
    url === "/api/access/assignments" ||
    url === "/api/access/approval-level" ||
    url === "/api/change-sets/:id/decision" ||
    (method === "PUT" && url === "/api/instance/approval")
  )
    return {
      204: empty("Success"),
      428: {
        description:
          "A fresh interactive browser Session is required. Prefer: interactive returns a sign-in location and bound state.",
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["location", "state"],
              properties: {
                location: { type: "string", format: "uri" },
                state: { type: "string" },
              },
            },
          },
        },
      },
    };
  if (
    (method === "PUT" && url === "/api/environments/:id/flush-connection") ||
    (method === "DELETE" && url === "/api/change-sets/current")
  )
    return { 204: empty("Success") };
  if (method === "GET") return { 200: { description: "Success" } };
  return { "2XX": { description: "Success" } };
}

export async function registerOpenApi(app: FastifyInstance) {
  await app.register(swagger, {
    openapi: {
      openapi: "3.1.0",
      info: {
        title: "nsgfw REST API",
        version: "1",
        description:
          "Regular API operations use scoped nsgfw Roles. Cookie-authenticated mutations require the console Origin.",
      },
      components: {
        securitySchemes: {
          bearer: {
            type: "http",
            scheme: "bearer",
            bearerFormat: "JWT",
            description:
              "Entra v2 access token for this API. Delegated callers need access_as_user. App-only callers need idtyp=app.",
          },
          session: {
            type: "apiKey",
            in: "cookie",
            name: "__Host-nsgfw-session",
          },
        },
      },
      security: [{ bearer: [] }, { session: [] }],
    },
    transform: ({ url, route }) => {
      const schema = route.schema ?? {};
      if (
        !url.startsWith("/api/") ||
        url === "/api/openapi.json" ||
        route.method === "OPTIONS"
      )
        return { url, schema: { hide: true } };
      const zoneFlows = url === "/api/zones/:id/flows";
      return {
        url,
        schema: {
          ...schema,
          response: zoneFlows
            ? { ...deniedResponses, ...zoneFlowsResponses }
            : {
                ...(schema.response ??
                  successResponses(url, String(route.method))),
                ...deniedResponses,
              },
          ...(zoneFlows && { querystring: zoneFlowsQuery }),
          ...(route.method === "POST" &&
            ["/api/environments", "/api/environments/check"].includes(url) && {
              body: environmentInput.toJSONSchema({ io: "input" }),
            }),
          ...(url === "/api/environments/:id/flush-connection" && {
            body: flushConnectionInput.toJSONSchema({ io: "input" }),
          }),
          ...(url === "/api/preferences" && {
            body: {
              type: "object",
              additionalProperties: false,
              required: ["language", "theme"],
              properties: {
                language: { enum: ["en", "de"] },
                theme: { enum: ["light", "dark"] },
              },
            },
          }),
          ...(url === "/api/instance/tool-paths" &&
            route.method === "PUT" && {
              body: adminToolPathsSchema.toJSONSchema({ io: "input" }),
            }),
          ...(url === "/api/instance/recovery" &&
            route.method === "GET" && { security: [] }),
          ...(browserOnly(url, String(route.method)) && {
            security:
              url === "/api/session"
                ? [{}, { session: [] }]
                : [{ session: [] }],
          }),
        },
      };
    },
  });
  app.get("/api/openapi.json", () => app.swagger());
}
