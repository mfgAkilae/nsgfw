import { environmentInput } from "@nsgfw/model/environments";
import swagger from "@fastify/swagger";
import type { FastifyInstance } from "fastify";
import { browserOnly } from "./api-principal.js";

const empty = (description: string) => ({ type: "null", description });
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
      return {
        url,
        schema: {
          ...schema,
          response: {
            ...(schema.response ?? successResponses(url, String(route.method))),
            ...deniedResponses,
          },
          ...(route.method === "POST" &&
            ["/api/environments", "/api/environments/check"].includes(url) && {
              body: environmentInput.toJSONSchema({ io: "input" }),
            }),
          ...(url === "/api/environments/:id/flush-connection" && {
            body: environmentInput
              .pick({ flushConnection: true })
              .required()
              .toJSONSchema({ io: "input" }),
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
