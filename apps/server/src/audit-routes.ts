import { auditHistory, type AuditFilter, type openDatabase } from "@nsgfw/db";
import type { FastifyInstance } from "fastify";

// Registered inside the authenticated InstanceAdmin route scope.
export function auditRoutes(
  app: FastifyInstance,
  db: ReturnType<typeof openDatabase>,
  tenantId: string,
) {
  app.get<{ Querystring: AuditFilter }>(
    "/api/audit-log",
    {
      schema: {
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            q: { type: "string", maxLength: 500 },
            scope: { type: "string", maxLength: 1000 },
            kind: { type: "string", maxLength: 64 },
            before: { type: "string", pattern: "^[1-9][0-9]{0,18}$" },
            from: { type: "string", format: "date-time" },
            to: { type: "string", format: "date-time" },
          },
        },
      },
    },
    async (req, reply) => {
      const { before, from, to } = req.query;
      if (
        (before && BigInt(before) > 9223372036854775807n) ||
        (from && to && Date.parse(from) > Date.parse(to))
      )
        return reply.code(400).send();
      return auditHistory(db, tenantId, req.query);
    },
  );
}
