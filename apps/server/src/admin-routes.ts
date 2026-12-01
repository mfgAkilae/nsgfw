import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  armedPullRequests,
  permissionHealth,
  jobHealth,
  instanceSettings,
  updateInstanceSettings,
  recentAlerts,
  queueTestAlert,
  updateEnvironmentSettings,
  environmentCatalog,
  setupStatus,
  hideSetup,
  terraformContractFiles,
  ruleBaseAsgPairs,
  type AccessActor,
} from "@nsgfw/db";
import {
  defaultInternalAddressSpace,
  instanceSettingsInput,
} from "@nsgfw/model";
import { hasRole, type AccessGrant } from "@nsgfw/model/access";
import {
  environmentSettingsInput,
  subscriptionId,
} from "@nsgfw/model/environments";
import type { SessionOptions } from "./session-routes.js";
import { certificateHealth } from "./certificate-health.js";

// Registered inside the signed-in API scope. Writes repeat the Scope check under the Access lock.
export function adminRoutes(
  app: FastifyInstance,
  options: SessionOptions,
  actor: (
    req: FastifyRequest,
  ) => AccessActor & { name: string; grants: AccessGrant[] },
) {
  const { db, tenantId, accessContact } = options;
  const isAdmin = (req: FastifyRequest) =>
    hasRole(actor(req).grants, "admin", ["instance"]);
  app.get("/api/instance/settings", async (req, reply) => {
    if (!isAdmin(req)) return reply.code(403).send();
    return {
      settings: await instanceSettings(db, tenantId, accessContact),
      tenantId,
      publicOrigin: options.origin,
      internalAddressSpace:
        (
          await db
            .selectFrom("rule_base_version as v")
            .leftJoin("version_translation as t", "t.version", "v.number")
            .select("t.internal_address_space")
            .orderBy("v.number", "desc")
            .limit(1)
            .executeTakeFirst()
        )?.internal_address_space ?? defaultInternalAddressSpace,
      toolClientId: options.toolClientId ?? null,
      toolSubnetIds: options.toolSubnetIds ?? [],
    };
  });
  app.patch("/api/instance/settings", async (req, reply) => {
    if (!isAdmin(req)) return reply.code(403).send();
    const patch = instanceSettingsInput.partial().safeParse(req.body);
    if (!patch.success || !Object.keys(patch.data).length)
      return reply.code(400).send();
    const status = await updateInstanceSettings(
      db,
      tenantId,
      actor(req),
      accessContact,
      patch.data,
    );
    return status === 409
      ? reply.code(409).send({ code: "alertDeliveryRunning" })
      : reply.code(status).send();
  });
  app.get("/api/instance/alerts", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    return (
      (await recentAlerts(db, tenantId, actor(req))) ?? reply.code(403).send()
    );
  });
  app.post("/api/instance/alerts/test", async (req, reply) =>
    reply.code(await queueTestAlert(db, tenantId, actor(req))).send(),
  );
  app.get("/api/health/readiness", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const { grants } = actor(req);
    const problems = await permissionHealth(db, tenantId, grants);
    if (!hasRole(grants, "viewer", ["instance"])) return { problems };
    const [settings, jobs, certificate, armed, asgPairs] = await Promise.all([
      instanceSettings(db, tenantId, accessContact),
      jobHealth(db).catch(() => {
        req.log.warn("Job health unavailable.");
        return null;
      }),
      certificateHealth(options.certificatePath),
      armedPullRequests(db, tenantId).catch(() => {
        req.log.warn("Armed pull requests unavailable.");
        return null;
      }),
      ruleBaseAsgPairs(db),
    ]);
    return {
      problems,
      alertConfigured: settings.alertChannel !== null,
      jobs,
      certificate,
      armedPullRequests: armed,
      asgPairs,
    };
  });
  app.get("/api/admin/setup", async (req, reply) => {
    if (!isAdmin(req)) return reply.code(403).send();
    return setupStatus(db, tenantId, actor(req).id);
  });
  app.put<{ Body: { hidden: boolean } }>(
    "/api/admin/setup/visibility",
    {
      schema: {
        body: {
          type: "object",
          properties: { hidden: { type: "boolean" } },
          required: ["hidden"],
          additionalProperties: false,
        },
      },
    },
    async (req, reply) => {
      return reply
        .code(await hideSetup(db, tenantId, actor(req), req.body.hidden))
        .send();
    },
  );
  app.get("/api/environments", async (req, reply) => {
    const grants = actor(req).grants;
    if (
      !isAdmin(req) &&
      !grants.some(
        (g) => g.role === "admin" && g.scope.startsWith("environment:"),
      )
    )
      return reply.code(403).send();
    return (await environmentCatalog(db, tenantId))
      .map((row) => row.environment)
      .filter((e) =>
        hasRole(grants, "admin", ["instance", "environment:" + e.id]),
      );
  });
  app.get<{ Params: { id: string } }>(
    "/api/environments/:id/terraform-contract",
    async (req, reply) => {
      const id = subscriptionId.safeParse(req.params.id);
      if (!id.success) return reply.code(400).send();
      // Repository metadata follows the Deployment view: Environment readers only.
      if (
        !hasRole(actor(req).grants, "viewer", [
          "environment:" + id.data,
          "instance",
        ])
      )
        return reply.code(403).send();
      const files = await terraformContractFiles(db, tenantId, id.data);
      if (!files) return reply.code(404).send();
      return reply.header("Cache-Control", "no-store").send(files);
    },
  );
  for (const [method, path, schema] of [
    ["PATCH", "settings", environmentSettingsInput.partial()],
    [
      "PUT",
      "flush-connection",
      environmentSettingsInput.pick({ flushConnection: true }),
    ],
  ] as const) {
    app.route<{ Params: { id: string } }>({
      method,
      url: "/api/environments/:id/" + path,
      handler: async (req, reply) => {
        const id = subscriptionId.safeParse(req.params.id);
        const patch = schema.safeParse(req.body);
        if (!id.success || !patch.success || !Object.keys(patch.data).length)
          return reply.code(400).send();
        return reply
          .code(
            await updateEnvironmentSettings(
              db,
              tenantId,
              actor(req),
              id.data,
              patch.data,
              options.git?.allowsAutoMerge.bind(options.git),
              options.git?.cancelAutoMerge?.bind(options.git),
            ),
          )
          .send();
      },
    });
  }
}
