import {
  auditChainHealth,
  collectAudit,
  requestAuditVerification,
  type AccessActor,
  type accessSession,
  type AuditCursor,
  type openDatabase,
} from "@nsgfw/db";
import { hasRole } from "@nsgfw/model/access";
import type { FastifyInstance, FastifyRequest } from "fastify";

const position = { type: "string", pattern: "^(0|[1-9][0-9]{0,18})$" };
const maxId = 9223372036854775807n;

export function auditCollectionRoutes(
  app: FastifyInstance,
  options:
    | { db: ReturnType<typeof openDatabase>; origin: string; tenantId: string }
    | undefined,
  session: (req: FastifyRequest) => ReturnType<typeof accessSession>,
) {
  app.register((scope) => {
    const admins = new WeakMap<FastifyRequest, AccessActor>();
    scope.addHook("onRequest", async (req, reply) => {
      if (
        req.method === "POST" &&
        options &&
        req.headers.origin !== options.origin
      )
        return reply.code(403).send();
      const actor = await session(req);
      if (!actor || !options) return reply.code(401).send();
      const admin = hasRole(actor.grants, "admin", ["instance"]);
      if (admin && actor.objectId && actor.sessionHash)
        admins.set(req, { id: actor.objectId, sessionHash: actor.sessionHash });
      if (
        !hasRole(actor.grants, "viewer", ["instance"]) ||
        (req.method === "POST" && !admin)
      )
        return reply.code(403).send();
    });
    scope.get<{ Querystring: AuditCursor }>(
      "/api/audit-log/export",
      {
        schema: {
          querystring: {
            type: "object",
            additionalProperties: false,
            properties: {
              after: position,
              through: position,
              afterHash: { type: "string", pattern: "^[a-f0-9]{64}$" },
              limit: { type: "integer", minimum: 1, maximum: 1000 },
            },
          },
        },
      },
      async (req, reply) => {
        if (!options) return reply.code(401).send();
        const { after = "0", through, afterHash } = req.query;
        if (
          BigInt(after) > maxId ||
          (through !== undefined &&
            (BigInt(through) > maxId || BigInt(through) < BigInt(after))) ||
          (afterHash && after === "0")
        )
          return reply.code(400).send();
        const page = await collectAudit(options.db, req.query);
        if (!page) return reply.code(409).send();
        return reply
          .type("application/x-ndjson")
          .header("X-Audit-Through", page.through)
          .header("X-Audit-Next", page.entries.at(-1)?.id ?? after)
          .header("X-Audit-Has-More", String(page.more))
          .send(
            page.entries.map((entry) => JSON.stringify(entry) + "\n").join(""),
          );
      },
    );
    scope.get("/api/health/audit-chain", async (req, reply) => {
      if (!options) return reply.code(401).send();
      return {
        ...(await auditChainHealth(options.db)),
        canVerify: admins.has(req),
      };
    });
    scope.post("/api/audit-log/verify", async (req, reply) => {
      if (!options) return reply.code(401).send();
      const actor = admins.get(req);
      if (
        !actor ||
        !(await requestAuditVerification(options.db, options.tenantId, actor))
      )
        return reply.code(403).send();
      return reply
        .header("Location", "/api/health/audit-chain")
        .code(202)
        .send();
    });
  });
}
