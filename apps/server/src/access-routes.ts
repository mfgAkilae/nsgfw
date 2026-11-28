import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  changeAssignment,
  readAccess,
  type AssignmentIntent,
  type accessSession,
} from "@nsgfw/db";
import {
  accessRoles,
  hasRole,
  type PrincipalKind,
  type AccessRole,
} from "@nsgfw/model/access";
import type { SessionOptions } from "./session-routes.js";

export function accessRoutes(
  app: FastifyInstance,
  options: SessionOptions | undefined,
  session: (request: FastifyRequest) => ReturnType<typeof accessSession>,
  prepareStepUp: (
    reply: FastifyReply,
    sessionHash: string,
    intent: AssignmentIntent,
  ) => Promise<{ location: string; state: string }>,
) {
  if (!options) {
    app.all("/api/access", (_req, reply) => reply.code(401).send());
    return;
  }
  app.register((router) => {
    const actors = new WeakMap<
      FastifyRequest,
      NonNullable<Awaited<ReturnType<typeof accessSession>>>
    >();
    function actor(req: FastifyRequest) {
      const active = actors.get(req);
      if (!active?.objectId || !active.sessionHash)
        throw new Error("Missing authenticated access administrator");
      return {
        id: active.objectId,
        name: active.displayName,
        sessionHash: active.sessionHash,
        grants: active.grants,
      };
    }
    router.addHook("onRequest", async (req, reply) => {
      if (
        !["GET", "HEAD"].includes(req.method) &&
        req.headers.origin !== options.origin
      )
        return reply.code(403).send();
      const active = await session(req);
      if (!active) return reply.code(401).send();
      if (!hasRole(active.grants, "admin")) return reply.code(403).send();
      actors.set(req, active);
    });
    router.get("/api/access", async (req) => {
      return readAccess(options.db, options.tenantId, actor(req).grants);
    });
    router.get<{ Querystring: { kind: PrincipalKind; q: string } }>(
      "/api/access/principals",
      {
        schema: {
          querystring: {
            type: "object",
            required: ["kind", "q"],
            properties: {
              kind: { enum: ["user", "group"] },
              q: { type: "string", minLength: 2, maxLength: 100 },
            },
          },
        },
      },
      async (req, reply) => {
        const directory = options.identityProvider.directory;
        if (!directory) return reply.code(503).send();
        try {
          return await directory.search(req.query.kind, req.query.q);
        } catch {
          return reply.code(503).send();
        }
      },
    );
    for (const method of ["PUT", "DELETE"] as const) {
      router.route<{
        Body: {
          scope: string;
          principalId: string;
          kind: PrincipalKind;
          role?: AccessRole;
        };
      }>({
        method,
        url: "/api/access/assignments",
        schema: {
          body: {
            type: "object",
            additionalProperties: false,
            required: [
              "scope",
              "principalId",
              "kind",
              ...(method === "PUT" ? ["role"] : []),
            ],
            properties: {
              scope: { type: "string", minLength: 1, maxLength: 2048 },
              principalId: { type: "string", format: "uuid" },
              kind: { enum: ["user", "group"] },
              ...(method === "PUT" && { role: { enum: accessRoles } }),
            },
          },
        },
        handler: async (req, reply) => {
          if (req.headers.authorization !== undefined)
            return reply.code(403).send();
          const active = actor(req);
          const result = await changeAssignment(
            options.db,
            options.tenantId,
            active,
            {
              scope: req.body.scope,
              principalId: req.body.principalId,
              kind: req.body.kind,
              ...(method === "PUT" && req.body.role && { role: req.body.role }),
            },
          );
          if (result.status === 428 && req.headers.prefer === "interactive") {
            let challenge: Awaited<ReturnType<typeof prepareStepUp>>;
            try {
              challenge = await prepareStepUp(
                reply,
                active.sessionHash,
                result.intent,
              );
            } catch {
              return reply.code(503).send();
            }
            return reply.code(428).send(challenge);
          }
          return reply.code(result.status).send();
        },
      });
    }
  });
}
