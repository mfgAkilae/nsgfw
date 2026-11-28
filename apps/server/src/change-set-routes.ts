import { listChangeSets, manageChangeSets, type AccessActor } from "@nsgfw/db";
import { hasRole, type AccessGrant } from "@nsgfw/model/access";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { SessionOptions } from "./session-routes.js";

export function changeSetRoutes(
  scope: FastifyInstance,
  { db, tenantId: tenant }: SessionOptions,
  actor: (
    request: FastifyRequest,
  ) => AccessActor & { name: string; grants: AccessGrant[] },
) {
  const who = (req: FastifyRequest) => ({ ...actor(req), tenant });
  const token = { type: "string", minLength: 1, maxLength: 1024 };
  const body = {
    type: "object",
    required: ["token"],
    additionalProperties: false,
    properties: { token },
  };
  const id = { type: "string", format: "uuid" };
  const params = { type: "object", required: ["id"], properties: { id } };
  scope.get("/api/change-sets", (req) =>
    listChangeSets(db, who(req), hasRole(actor(req).grants, "editor")),
  );
  scope.post<{ Body: { token: string } }>(
    "/api/change-sets",
    { schema: { body } },
    async (req, reply) =>
      reply
        .code(
          await manageChangeSets(db, who(req), req.body.token, { kind: "new" }),
        )
        .send(),
  );
  scope.put<{ Params: { id: string }; Body: { token: string } }>(
    "/api/change-sets/:id/current",
    { schema: { params, body } },
    async (req, reply) =>
      reply
        .code(
          await manageChangeSets(db, who(req), req.body.token, {
            kind: "select",
            id: req.params.id,
          }),
        )
        .send(),
  );
  scope.put<{
    Params: { id: string };
    Body: { token: string; description: string; ticket: string };
  }>(
    "/api/change-sets/:id/details",
    {
      schema: {
        params,
        body: {
          ...body,
          required: ["token", "description", "ticket"],
          properties: {
            token,
            description: { type: "string", maxLength: 2000 },
            ticket: { type: "string", maxLength: 256 },
          },
        },
      },
    },
    async (req, reply) =>
      reply
        .code(
          await manageChangeSets(db, who(req), req.body.token, {
            kind: "details",
            id: req.params.id,
            description: req.body.description,
            ticket: req.body.ticket,
          }),
        )
        .send(),
  );
  for (const method of ["PUT", "DELETE"] as const) {
    scope.route<{
      Params: { id: string; editor: string };
      Body: { token: string };
    }>({
      method,
      url: "/api/change-sets/:id/co-editors/:editor",
      schema: {
        body,
        params: {
          type: "object",
          required: ["id", "editor"],
          properties: { id, editor: { type: "string", format: "uuid" } },
        },
      },
      handler: async (req, reply) =>
        reply
          .code(
            await manageChangeSets(db, who(req), req.body.token, {
              kind: method === "PUT" ? "add" : "remove",
              id: req.params.id,
              editor: req.params.editor.toLowerCase(),
            }),
          )
          .send(),
    });
  }
}
