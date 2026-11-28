import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AccessGrant } from "@nsgfw/model/access";
import {
  deploymentDetail,
  deploymentHistory,
  deploymentOverview,
} from "@nsgfw/db";
import type { SessionOptions } from "./session-routes.js";

export function deploymentRoutes(
  app: FastifyInstance,
  options: SessionOptions,
  actor: (req: FastifyRequest) => { grants: AccessGrant[] },
) {
  const { db, tenantId } = options;
  app.get("/api/deployments/overview", (req) =>
    deploymentOverview(db, tenantId, actor(req).grants),
  );
  app.get("/api/deployments", (req) =>
    deploymentHistory(db, tenantId, actor(req).grants),
  );
  app.get<{ Params: { environmentId: string; version: number } }>(
    "/api/deployments/:environmentId/:version",
    {
      schema: {
        params: {
          type: "object",
          required: ["environmentId", "version"],
          properties: {
            environmentId: { type: "string", format: "uuid" },
            version: { type: "integer", minimum: 1, maximum: 2147483647 },
          },
        },
      },
    },
    async (req, reply) => {
      const view = await deploymentDetail(
        db,
        tenantId,
        actor(req).grants,
        req.params,
      );
      return view ?? reply.code(404).send();
    },
  );
}
