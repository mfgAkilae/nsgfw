import type { AccessGrant } from "@nsgfw/model/access";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { sql } from "kysely";
import {
  armedPullRequests,
  auditTransaction,
  recoveryWorkspace,
  recoveryStatus,
  startRecovery,
} from "@nsgfw/db";
import { recoveryDifferences } from "./recovery-differences.js";
import { acceptsOrigin } from "./api-principal.js";
import { replyToCriticalChange, type PrepareStepUp } from "./step-up.js";
import type { SessionOptions } from "./session-routes.js";

export function recoveryRoutes(
  app: FastifyInstance,
  options: SessionOptions | undefined,
  session: (
    request: FastifyRequest,
  ) => Promise<
    | { instanceAdmin?: boolean; sessionHash: string; grants: AccessGrant[] }
    | undefined
  >,
  stepUp: PrepareStepUp,
) {
  app.get("/api/instance/recovery/differences", async (request, reply) => {
    const browser = await session(request);
    if (!options || !browser) return reply.code(401).send();
    if (!browser.instanceAdmin) return reply.code(403).send();
    if (!(await recoveryStatus(options.db)).since)
      return reply.code(409).send();
    if (!options.recoveryResources) return reply.code(503).send();
    const { rows } =
      await sql`select from environment e left join drift_check c on c.environment_id=e.id
      where e.tenant_id=${options.tenantId} and exists(select from deployed_state s where s.environment_id=e.id and s.kind='subnet')
      and (c.reconciled_through is null or c.unavailable or c.reconciled_through < now()-interval '24 hours') limit 1`.execute(
        options.db,
      );
    reply.header("Recovery-Observation", rows.length ? "partial" : "complete");
    return recoveryDifferences(
      options.db,
      options.tenantId,
      browser.grants,
      options.recoveryResources,
    );
  });
  // Confirm is the Terraform way out: the difference was seen, is wanted and
  // stays Drift. Recovery mode has no pull requests to overwrite it.
  for (const [path, confirm] of [
    ["/api/instance/recovery/leave", false],
    ["/api/instance/recovery/confirm", true],
  ] as const)
    app.post<{
      Body: {
        environmentId: string;
        resourceId: string;
        revision: string;
        since: string;
      };
    }>(
      path,
      {
        schema: {
          body: {
            type: "object",
            additionalProperties: false,
            required: ["environmentId", "resourceId", "revision", "since"],
            properties: {
              environmentId: { type: "string", format: "uuid" },
              resourceId: { type: "string", minLength: 1, maxLength: 2048 },
              revision: { type: "string", pattern: "^[a-f0-9]{64}$" },
              since: { type: "string", format: "date-time" },
            },
          },
        },
      },
      async (request, reply) => {
        if (!options || !acceptsOrigin(request, options.origin))
          return reply.code(403).send();
        const browser = await session(request);
        if (!browser) return reply.code(401).send();
        if (!browser.instanceAdmin) return reply.code(403).send();
        if (!options.recoveryResources) return reply.code(503).send();
        const { revision, resourceId, environmentId, since } = request.body;
        const differences = await recoveryDifferences(
          options.db,
          options.tenantId,
          browser.grants,
          options.recoveryResources,
        );
        if (
          !differences.some(
            (d) =>
              d.present &&
              d.revision === revision &&
              d.resourceId === resourceId &&
              d.environmentId === environmentId &&
              (!confirm ||
                (d.deploymentMode === "Terraform" && d.group !== "unknown")),
          )
        )
          return reply.code(409).send();
        const status = await auditTransaction(
          options.db,
          async (trx, record) => {
            const state = await sql<{
              since: Date;
            }>`select since from instance_recovery where not identity_pending and not check_pending and checked_at>now()-interval '24 hours' and since is not null for share`.execute(
              trx,
            );
            if (state.rows[0]?.since.toISOString() !== since) return 409;
            const admin = await trx
              .selectFrom("auth_session")
              .select(["object_id", "display_name"])
              .where("tenant_id", "=", options.tenantId)
              .where("session_hash", "=", browser.sessionHash)
              .where("instance_admin", "=", true)
              .where(
                sql<boolean>`least(expires_at,idle_until)>statement_timestamp()`,
              )
              .forShare()
              .executeTakeFirst();
            if (!admin) return 403;
            const saved =
              await sql`insert into recovery_difference_decision(environment_id,recovery_since,revision,resource_id,confirmed)
            values(${environmentId},(select since from instance_recovery),${revision},${resourceId},${confirm})
            on conflict(environment_id,recovery_since,revision) do update set confirmed=true
              where excluded.confirmed and not recovery_difference_decision.confirmed
            returning revision`.execute(trx);
            if (saved.rows.length)
              record({
                tenantId: options.tenantId,
                actorId: admin.object_id,
                actor: admin.display_name,
                kind: "settings",
                action: confirm ? "confirmTerraformDifference" : "leaveAsDrift",
                subject: resourceId,
                reason: confirm
                  ? "Seen and wanted; it stays Drift"
                  : "Leave as Drift",
                result: revision,
                scopes: ["environment:" + environmentId],
              });
            return 204;
          },
        );
        return reply.code(status).send();
      },
    );
  app.get("/api/instance/recovery/workspace", async (request, reply) => {
    const browser = await session(request);
    if (!options || !browser) return reply.code(401).send();
    if (!browser.instanceAdmin) return reply.code(403).send();
    const [workspace, armed] = await Promise.all([
      recoveryWorkspace(options.db, options.tenantId),
      armedPullRequests(options.db, options.tenantId).catch(() => {
        request.log.warn("Armed pull requests unavailable.");
        return null;
      }),
    ]);
    const handovers = [];
    for (const h of workspace.handovers) {
      let resources: string[] | null = null;
      if (options.recoveryResources) {
        try {
          const rows = await options.recoveryResources(h.subscriptions);
          resources = rows
            .filter((row) =>
              Object.entries(row.tags ?? {}).some(
                ([key, value]) =>
                  key.toLowerCase() === "nsgfw-managed-by" &&
                  typeof value === "string" &&
                  h.previousInstances.includes(value),
              ),
            )
            .map((row) => String(row.id));
        } catch {
          /* A failed read keeps the Handover fenced. Exit remains available. */
        }
      }
      handovers.push({
        id: h.id,
        name: h.name,
        deploymentMode: h.deploymentMode,
        previous: h.previous,
        current: h.current,
        zones: h.zones,
        resources,
      });
    }
    return { ...workspace, handovers, armedPullRequests: armed };
  });
  app.post<{ Body: { reason: string } }>(
    "/api/instance/recovery",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["reason"],
          properties: {
            reason: { type: "string", minLength: 1, maxLength: 500 },
          },
        },
      },
    },
    async (request, reply) => {
      if (!options || !acceptsOrigin(request, options.origin))
        return reply.code(403).send();
      const browser = await session(request);
      if (!browser) return reply.code(401).send();
      if (!browser.instanceAdmin) return reply.code(403).send();
      const reason = request.body.reason.trim();
      if (!reason) return reply.code(400).send();
      return replyToCriticalChange(
        request,
        reply,
        browser.sessionHash,
        stepUp,
        await startRecovery(
          options.db,
          options.tenantId,
          browser.sessionHash,
          reason,
        ),
      );
    },
  );
  app.post<{ Body: { reason: string; since: string } }>(
    "/api/instance/recovery/end",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["reason", "since"],
          properties: {
            reason: { type: "string", minLength: 1, maxLength: 500 },
            since: { type: "string", format: "date-time" },
          },
        },
      },
    },
    async (request, reply) => {
      if (!options || !acceptsOrigin(request, options.origin))
        return reply.code(403).send();
      const browser = await session(request);
      if (!browser) return reply.code(401).send();
      if (!browser.instanceAdmin) return reply.code(403).send();
      const reason = request.body.reason.trim();
      if (!reason) return reply.code(400).send();
      return replyToCriticalChange(
        request,
        reply,
        browser.sessionHash,
        stepUp,
        {
          status: 428,
          intent: {
            requestedAuthTime: Math.floor(Date.now() / 1000),
            recoveryReason: reason,
            endSince: request.body.since,
          },
        },
      );
    },
  );
  app.post<{
    Body: {
      action: "move" | "copy";
      since: string;
      objectId: string;
      clientId: string;
      shutDown?: boolean;
      noRestart?: boolean;
    };
  }>(
    "/api/instance/recovery/identity",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["action", "since", "objectId", "clientId"],
          properties: {
            action: { enum: ["move", "copy"] },
            since: { type: "string", format: "date-time" },
            objectId: { type: "string", format: "uuid" },
            clientId: { type: "string", format: "uuid" },
            shutDown: { type: "boolean" },
            noRestart: { type: "boolean" },
          },
        },
      },
    },
    async (request, reply) => {
      if (!options || !acceptsOrigin(request, options.origin))
        return reply.code(403).send();
      const browser = await session(request);
      if (!browser) return reply.code(401).send();
      if (!browser.instanceAdmin) return reply.code(403).send();
      const { action, since, objectId, clientId, shutDown, noRestart } =
        request.body;
      if (action === "move" && !(shutDown && noRestart))
        return reply.code(400).send();
      return replyToCriticalChange(
        request,
        reply,
        browser.sessionHash,
        stepUp,
        {
          status: 428,
          intent: {
            recoveryReason:
              action === "move"
                ? "Old installation shut down and will not restart"
                : "Copy to a new Instance ID",
            requestedAuthTime: Math.floor(Date.now() / 1000),
            identityChoice: { action, since, objectId, clientId },
          },
        },
      );
    },
  );
  app.post<{
    Body: { environmentId: string; instanceId: string; confirmed: boolean };
  }>(
    "/api/instance/recovery/handover",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["instanceId", "environmentId", "confirmed"],
          properties: {
            instanceId: { type: "string", format: "uuid" },
            environmentId: { type: "string", format: "uuid" },
            confirmed: { const: true },
          },
        },
      },
    },
    async (request, reply) => {
      if (!options || !acceptsOrigin(request, options.origin))
        return reply.code(403).send();
      const browser = await session(request);
      if (!browser) return reply.code(401).send();
      if (!browser.instanceAdmin) return reply.code(403).send();
      if (!options.recoveryResources || !options.recoveryArm)
        return reply.code(503).send();
      const { environmentId, instanceId } = request.body;
      return replyToCriticalChange(
        request,
        reply,
        browser.sessionHash,
        stepUp,
        {
          status: 428,
          intent: {
            recoveryReason:
              "The previous Instance no longer writes in this Environment",
            requestedAuthTime: Math.floor(Date.now() / 1000),
            handover: { environmentId, instanceId },
          },
        },
      );
    },
  );
}
