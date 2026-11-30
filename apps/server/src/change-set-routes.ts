import {
  claimExpiryProposal,
  listChangeSets,
  manageChangeSets,
  type AccessActor,
} from "@nsgfw/db";
import { hasRole, type AccessGrant } from "@nsgfw/model/access";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { SessionOptions } from "./session-routes.js";

export function changeSetRoutes(
  scope: FastifyInstance,
  { db, tenantId: tenant, identityProvider }: SessionOptions,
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
  scope.get<{ Querystring: { all?: string } }>(
    "/api/change-sets",
    async (req, reply) => {
      const result = await listChangeSets(
        db,
        who(req),
        req.query.all === "true",
      );
      return reply
        .header("Cache-Control", "no-store")
        .code(result.status)
        .send(result.body);
    },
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
  scope.get<{ Querystring: { q: string } }>(
    "/api/change-sets/people",
    {
      schema: {
        querystring: {
          type: "object",
          required: ["q"],
          properties: {
            q: { type: "string", minLength: 2, maxLength: 100 },
          },
        },
      },
    },
    async (req, reply) => {
      if (!hasRole(who(req).grants, "editor")) return reply.code(403).send();
      const directory = identityProvider.directory;
      if (!directory) return reply.code(503).send();
      try {
        return await directory.search("user", req.query.q);
      } catch {
        return reply.code(503).send();
      }
    },
  );
  scope.put<{
    Params: { id: string };
    Body: { token: string; editor: string; expectedOwner: string };
  }>(
    "/api/change-sets/:id/owner",
    {
      schema: {
        params,
        body: {
          ...body,
          required: ["token", "editor", "expectedOwner"],
          properties: {
            token,
            editor: id,
            expectedOwner: { type: "string", minLength: 1, maxLength: 256 },
          },
        },
      },
    },
    async (req, reply) => {
      const author = who(req);
      if (!hasRole(author.grants, "editor")) return reply.code(403).send();
      const editor = req.body.editor.toLowerCase();
      const exists = await identityProvider.directory
        ?.userExists?.(editor)
        .catch(() => undefined);
      return reply
        .code(
          await manageChangeSets(db, author, req.body.token, {
            kind: "handover",
            id: req.params.id,
            editor,
            expectedOwner: req.body.expectedOwner,
            recipientExists: exists,
          }),
        )
        .send();
    },
  );
  scope.post<{ Params: { id: string }; Body: { token: string } }>(
    "/api/change-sets/:id/take-over",
    { schema: { params, body } },
    async (req, reply) =>
      reply
        .code(
          await manageChangeSets(db, who(req), req.body.token, {
            kind: "takeOver",
            id: req.params.id,
          }),
        )
        .send(),
  );
  scope.post<{
    Params: { id: string };
    Body: { token: string; reason: string };
  }>(
    "/api/change-sets/:id/dismiss",
    {
      schema: {
        params,
        body: {
          ...body,
          required: ["token", "reason"],
          properties: {
            token,
            reason: { type: "string", minLength: 1, maxLength: 2000 },
          },
        },
      },
    },
    async (req, reply) =>
      reply
        .code(
          await manageChangeSets(db, who(req), req.body.token, {
            kind: "dismiss",
            id: req.params.id,
            reason: req.body.reason,
          }),
        )
        .send(),
  );
  scope.post<{ Params: { id: string }; Body: { token: string } }>(
    "/api/change-sets/:id/take-over-expiry",
    { schema: { params, body } },
    async (req, reply) => {
      const status = await claimExpiryProposal(
        db,
        tenant,
        who(req),
        req.params.id,
        { management: true, token: req.body.token },
      );
      return reply.code(status === 200 ? 204 : status).send();
    },
  );
  scope.post<{
    Params: { id: string };
    Body: { reason: string; token?: string };
  }>(
    "/api/change-sets/:id/dismiss-expiry",
    {
      schema: {
        params,
        body: {
          type: "object",
          required: ["reason"],
          additionalProperties: false,
          properties: {
            token,
            reason: { type: "string", minLength: 1, maxLength: 2000 },
          },
        },
      },
    },
    async (req, reply) =>
      reply
        .code(
          await claimExpiryProposal(db, tenant, who(req), req.params.id, {
            management: true,
            dismissal: req.body.reason,
            ...(req.body.token !== undefined && { token: req.body.token }),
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
