import {
  auditHistory,
  auditTransaction,
  failedMutationContext,
  type AuditFilter,
  type openDatabase,
} from "@nsgfw/db";
import type { FastifyInstance, FastifyRequest } from "fastify";

import type { AccessGrant } from "@nsgfw/model/access";

// Registered inside the signed-in console scope.
export function auditRoutes(
  app: FastifyInstance,
  db: ReturnType<typeof openDatabase>,
  tenantId: string,
  grants: (req: FastifyRequest) => AccessGrant[],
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
        (from && to && Date.parse(from) > Date.parse(to)) ||
        // The date-time format admits a leap second (23:59:60), Date does not.
        [from, to].some((d) => d && Number.isNaN(Date.parse(d)))
      )
        return reply.code(400).send();
      return auditHistory(db, tenantId, req.query, grants(req));
    },
  );
}

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}
export async function recordFailedRequest(
  db: ReturnType<typeof openDatabase>,
  tenantId: string,
  actor: { id: string; name: string; admin: boolean },
  request: FastifyRequest,
  path: string,
  status: number,
  payload: unknown,
) {
  const body = fields(request.body);
  const scheduling = path === "/api/versions/schedule";
  const emergency = path === "/api/versions/emergency";
  const committing = scheduling || emergency || path === "/api/versions";
  const pathSettings = path === "/api/instance/tool-paths";
  const onboarding = path === "/api/zones/onboarding";
  const sourceDecision = path === "/api/zones/onboarding/source-decision";
  const acknowledgment = path === "/api/zones/onboarding/acknowledgments";
  const flush = path === "/api/environments/:id/flush-connection";
  const retry = path === "/api/deployments/:environmentId/:version/retry";
  const params = fields(request.params);
  const history =
    path === "/api/versions/:version/:action" &&
    (params.action === "restore" || params.action === "revert") &&
    typeof params.version === "number"
      ? { action: params.action, version: params.version }
      : undefined;
  const requestedSet = committing
    ? body.setId
    : path.startsWith("/api/change-sets/:id/")
      ? params.id
      : undefined;
  const setId =
    typeof requestedSet === "string" && uuid.test(requestedSet)
      ? requestedSet
      : undefined;
  // Every refused action carries the Scopes it touches, whoever tried it
  // (ADR 0012); the context reads only the actor's own Change sets.
  const target =
    onboarding &&
    typeof body.environmentId === "string" &&
    uuid.test(body.environmentId) &&
    typeof body.subnetId === "string" &&
    body.subnetId.length <= 2048
      ? { environmentId: body.environmentId, subnetId: body.subnetId }
      : flush && typeof params.id === "string" && uuid.test(params.id)
        ? { environmentId: params.id }
        : undefined;
  const workspace =
    !!history ||
    onboarding ||
    acknowledgment ||
    sourceDecision ||
    /^\/api\/(?:rules|objects|change-sets)\//.test(path);
  // Domain handlers send reason codes. Ignore validation details and all request text.
  const response =
    (committing || onboarding || pathSettings || history) &&
    typeof payload === "string" &&
    payload.startsWith("{")
      ? fields(JSON.parse(payload))
      : {};
  const reason =
    typeof response.reason === "string" &&
    /^[a-zA-Z]{1,64}$/.test(response.reason)
      ? response.reason
      : "Requested a console change";
  await auditTransaction(db, async (trx, record) => {
    const context = await failedMutationContext(
      trx,
      tenantId,
      actor.id,
      workspace || !!setId,
      setId,
      target,
    );
    record({
      tenantId,
      actorId: actor.id,
      actor: actor.name,
      kind: status === 403 ? "denied" : "failed",
      action:
        path === "/api/deployments/drift/overwrite" ||
        path === "/api/deployments/drift/terraform-overwrite"
          ? "overwriteDrift"
          : path === "/api/deployments/drift/adopt"
            ? "adoptDrift"
            : sourceDecision
              ? "refreshImport"
              : acknowledgment
                ? "acknowledgeImport"
                : pathSettings
                  ? "setToolPaths"
                  : retry
                    ? "retryArmDeployment"
                    : flush
                      ? "setFlushConnection"
                      : history
                        ? history.action === "restore"
                          ? "restoreVersion"
                          : "revertCommit"
                        : onboarding
                          ? "onboardZone"
                          : emergency
                            ? "emergencyCommit"
                            : scheduling
                              ? "scheduleCommit"
                              : committing
                                ? "commit"
                                : "attemptMutation",
      subject: history
        ? "V" +
          String(history.version) +
          (Number.isSafeInteger(body.head) ? " on V" + String(body.head) : "")
        : request.method + " " + path,
      reason,
      result: "HTTP " + String(status),
      ...context,
    });
  });
}
