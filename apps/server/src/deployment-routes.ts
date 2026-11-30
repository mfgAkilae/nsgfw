import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  deploymentDetail,
  deploymentHistory,
  deploymentOverview,
  driftReport,
  adoptDrift,
  recoveryStatus,
  requestOverwrite,
  requestTerraformOverwrite,
  terraformDriftView,
  type OverwriteSelection,
  type TerraformOverwriteSelection,
  type DriftSelection,
  scopedDeploymentRead,
  retryArmDeployment,
  type AccessActor,
  type DeploymentReader,
} from "@nsgfw/db";
import {
  deploymentDetailSchema,
  deploymentHistorySchema,
  deploymentOverviewSchema,
  driftReportSchema,
} from "@nsgfw/model/deployments";
import type { SessionOptions } from "./session-routes.js";

export function deploymentRoutes(
  app: FastifyInstance,
  options: SessionOptions | undefined,
  actor: (req: FastifyRequest) => AccessActor & { name: string },
) {
  if (!options) return;
  const { db, tenantId } = options;
  async function read(
    req: FastifyRequest,
    reply: FastifyReply,
    query: DeploymentReader<unknown>,
  ) {
    const result = await scopedDeploymentRead(db, tenantId, actor(req), query);
    return reply
      .header("Cache-Control", "no-store")
      .code(result.status)
      .send(result.body);
  }
  app.get(
    "/api/deployments/overview",
    { schema: { response: { 200: deploymentOverviewSchema.toJSONSchema() } } },
    (req, reply) =>
      read(req, reply, (trx, grants) =>
        deploymentOverview(trx, tenantId, grants),
      ),
  );
  app.get(
    "/api/deployments",
    { schema: { response: { 200: deploymentHistorySchema.toJSONSchema() } } },
    (req, reply) =>
      read(req, reply, (trx, grants) =>
        deploymentHistory(trx, tenantId, grants),
      ),
  );
  app.get(
    "/api/deployments/drift",
    { schema: { response: { 200: driftReportSchema.toJSONSchema() } } },
    (req, reply) =>
      read(req, reply, async (trx, grants) => {
        const report = await driftReport(trx, tenantId, grants);
        const recovery = await recoveryStatus(trx);
        const terraform = await terraformDriftView(
          trx,
          tenantId,
          grants,
          !recovery.checkComplete || recovery.identityDecisionRequired
            ? "held"
            : recovery.mode === "recovery"
              ? "recovery"
              : "normal",
        );
        return terraform.length ? { ...report, terraform } : report;
      }),
  );
  app.post<{ Body: OverwriteSelection }>(
    "/api/deployments/drift/overwrite",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["environmentId", "resourceId", "checkedAt"],
          properties: {
            recoveryConfirmed: { type: "boolean" },
            recoverySince: { type: "string", format: "date-time" },
            environmentId: { type: "string", format: "uuid" },
            resourceId: { type: "string", maxLength: 4096 },
            checkedAt: { type: "string", format: "date-time" },
          },
        },
      },
    },
    async (req, reply) => {
      const result = await requestOverwrite(db, tenantId, actor(req), req.body);
      return typeof result === "number"
        ? reply.code(result).send()
        : reply.code(result.status).send({ reason: result.reason });
    },
  );
  app.post<{ Body: TerraformOverwriteSelection }>(
    "/api/deployments/drift/terraform-overwrite",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["environmentId", "root", "reviewed"],
          properties: {
            environmentId: { type: "string", format: "uuid" },
            root: { type: "string", minLength: 1, maxLength: 1024 },
            reviewed: { type: "string", pattern: "^[a-f0-9]{64}$" },
          },
        },
        response: {
          202: { type: "null", description: "Overwrite pull request queued" },
          403: {
            type: "null",
            description: "The editor Role is missing in an affected Zone",
          },
          404: {
            type: "null",
            description: "Root module absent or outside the granted Scope",
          },
          409: {
            type: "null",
            description:
              "The reviewed Drift changed, or the Environment cannot take a pull request now",
          },
        },
      },
    },
    async (req, reply) =>
      reply
        .code(
          await requestTerraformOverwrite(db, tenantId, actor(req), req.body),
        )
        .send(),
  );
  app.post<{ Body: DriftSelection }>(
    "/api/deployments/drift/adopt",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["environmentId", "resourceId", "field", "checkedAt"],
          properties: {
            environmentId: { type: "string", format: "uuid" },
            resourceId: { type: "string", maxLength: 4096 },
            field: { type: "string", maxLength: 1024 },
            recoverySince: { type: "string", format: "date-time" },
            checkedAt: { type: "string", format: "date-time" },
          },
        },
      },
    },
    async (req, reply) =>
      reply.code(await adoptDrift(db, tenantId, actor(req), req.body)).send(),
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
  app.get<{ Params: Params }>(
    url,
    {
      schema: {
        ...schema,
        response: { 200: deploymentDetailSchema.toJSONSchema() },
      },
    },
    (req, reply) =>
      read(req, reply, (trx, grants) =>
        deploymentDetail(trx, tenantId, grants, req.params),
      ),
  );
  app.post<{ Params: Params; Querystring: { writeId?: string } }>(
    url + "/retry",
    {
      schema: {
        ...schema,
        response: {
          202: { type: "null", description: "Retry queued" },
          404: {
            type: "null",
            description: "Deployment absent or outside the granted Scope",
          },
          409: {
            type: "null",
            description: "Retry already queued or no eligible write",
          },
        },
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
