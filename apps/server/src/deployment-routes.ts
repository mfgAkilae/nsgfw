import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  deploymentDetail,
  deploymentHistory,
  deploymentOverview,
  retryArmDeployment,
  type AccessActor,
} from "@nsgfw/db";
import type { AccessGrant } from "@nsgfw/model/access";
import type { SessionOptions } from "./session-routes.js";

export function deploymentRoutes(
  app: FastifyInstance,
  options: SessionOptions | undefined,
  actor: (
    req: FastifyRequest,
  ) => AccessActor & { name: string; grants: AccessGrant[] },
) {
  if (!options) return;
  const { db, tenantId } = options;
  app.get("/api/deployments/overview", async (req, reply) =>
    reply
      .header("Cache-Control", "no-store")
      .send(await deploymentOverview(db, tenantId, actor(req).grants)),
  );
  app.get("/api/deployments", async (req, reply) =>
    reply
      .header("Cache-Control", "no-store")
      .send(await deploymentHistory(db, tenantId, actor(req).grants)),
  );
  type Params = { environmentId: string; version: number };
  const url = "/api/deployments/:environmentId/:version";
  const schema = {
    params: {
      type: "object",
      properties: {
        environmentId: { type: "string", format: "uuid" },
        version: { type: "integer", minimum: 1, maximum: 2147483647 },
      },
      required: ["environmentId", "version"],
    },
  };
  app.get<{ Params: Params }>(url, { schema }, async (req, reply) => {
    const result = await deploymentDetail(
      db,
      tenantId,
      actor(req).grants,
      req.params,
    );
    return result
      ? reply.header("Cache-Control", "no-store").send(result)
      : reply.code(404).send();
  });
  app.post<{ Params: Params; Querystring: { writeId?: string } }>(
    url + "/retry",
    {
      schema: {
        ...schema,
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            writeId: { type: "string", minLength: 1, maxLength: 4096 },
          },
        },
      },
    },
    async (req, reply) => {
      const { environmentId, version } = req.params;
      return reply
        .code(
          await retryArmDeployment(
            options.db,
            options.tenantId,
            environmentId,
            version,
            actor(req),
            req.query.writeId,
          ),
        )
        .send();
    },
  );
}
