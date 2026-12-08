import { replyToCriticalChange, type PrepareStepUp } from "./step-up.js";
import { Worker } from "node:worker_threads";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  cancelSchedule,
  scheduleNotices,
  type ScheduleTime,
  draftPolicyCheck,
  grantPrecheckWaiver,
  readPrecheckWaivers,
  withdrawPrecheckWaiver,
  lockedReceipt,
  decideEmergency,
  emergencyReviews,
  emergencyHistory,
  historyDraft,
  type HistoryAction,
  type HistorySelection,
  approvalLevel,
  approvalChosen,
  setApprovalLevel,
  setScopedLevel,
  reviewInbox,
  readHandover,
  personalInbox,
  decideReview,
  type Decision,
  versionList,
  readableCommitSets,
  exportVisibleVersion,
  compareVisibleVersions,
  deploymentBadges,
  scopedDeploymentRead,
  databaseUrlForWorker,
  type ApprovalLevel,
  recoveryStatus,
  type CommitRequest,
  type PrecheckResource,
  type PrecheckContext,
  type commitVersion,
  type CommitSettings,
  type AccessActor,
  changeSetTerraformRoots,
} from "@nsgfw/db";
import type { WriterTarget } from "@nsgfw/model";
import type { SessionOptions } from "./session-routes.js";
import { hasRole, type AccessGrant } from "@nsgfw/model/access";

export interface CommitJob {
  url: string;
  actor: AccessActor & { name: string };
  settings: CommitSettings;
  request: CommitRequest;
  schedule?: ScheduleTime;
  emergencyEvidence?: NonNullable<
    Awaited<ReturnType<typeof draftPolicyCheck>>["emergency"]
  >;
  readWriters: boolean;
}
type CommitResult = Awaited<ReturnType<typeof commitVersion>>;

export function versionRoutes(
  app: FastifyInstance,
  options: SessionOptions | undefined,
  actor: (
    req: FastifyRequest,
  ) => CommitJob["actor"] & { grants: AccessGrant[] },
  prepareStepUp: PrepareStepUp,
) {
  if (!options) return;
  const { db, tenantId } = options;
  const running = new Set<Worker>();
  app.addHook("onClose", async () => {
    await Promise.all([...running].map((worker) => worker.terminate()));
  });
  const integer = { type: "integer", minimum: 0, maximum: 2147483647 };
  app.post<{ Params: { id: string; revision: number } }>(
    "/api/change-sets/:id/previews/:revision/policy-check",
    {
      schema: {
        params: {
          type: "object",
          properties: {
            id: { type: "string", format: "uuid" },
            revision: { ...integer, minimum: 1 },
          },
          required: ["id", "revision"],
        },
      },
    },
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      if (!options.checkPlannedPolicies) return reply.code(503).send();
      const result = await draftPolicyCheck(
        db,
        tenantId,
        actor(req),
        req.params.id,
        req.params.revision,
        options.checkPlannedPolicies,
        options.paths,
      );
      return reply.code(result.status).send(result.body);
    },
  );
  const digest = { type: "string", pattern: "^[0-9a-f]{64}$" };
  const setParams = {
    type: "object",
    properties: { id: { type: "string", format: "uuid" } },
    required: ["id"],
  };
  app.get<{ Params: { id: string } }>(
    "/api/change-sets/:id/precheck-waivers",
    { schema: { params: setParams } },
    async (req, reply) => {
      const result = await readPrecheckWaivers(
        db,
        tenantId,
        actor(req),
        req.params.id,
      );
      return reply
        .header("Cache-Control", "no-store")
        .code(result.status)
        .send(result.body);
    },
  );
  app.post<{
    Params: { id: string };
    Body: { revision: number; keys: string[]; reason: string };
  }>(
    "/api/change-sets/:id/precheck-waivers",
    {
      schema: {
        params: setParams,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["revision", "keys", "reason"],
          properties: {
            revision: { ...integer, minimum: 1 },
            keys: {
              type: "array",
              items: digest,
              minItems: 1,
              maxItems: 100,
            },
            reason: { type: "string", pattern: "\\S", maxLength: 2000 },
          },
        },
      },
    },
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      const who = actor(req);
      if (!("sessionHash" in who) || !hasRole(who.grants, "admin"))
        return reply.code(403).send({ reason: "adminRequired" });
      if (!options.checkPlannedPolicies) return reply.code(503).send();
      const result = await grantPrecheckWaiver(
        db,
        tenantId,
        who,
        req.params.id,
        req.body.revision,
        req.body.keys,
        req.body.reason,
        options.checkPlannedPolicies,
        options.paths,
      );
      return reply
        .code(result.status)
        .send("body" in result ? result.body : undefined);
    },
  );
  app.delete<{ Params: { id: string; waiver: string } }>(
    "/api/change-sets/:id/precheck-waivers/:waiver",
    {
      schema: {
        params: {
          type: "object",
          properties: {
            id: { type: "string", format: "uuid" },
            waiver: digest,
          },
          required: ["id", "waiver"],
        },
      },
    },
    async (req, reply) => {
      const who = actor(req);
      if (!("sessionHash" in who) || !hasRole(who.grants, "admin"))
        return reply.code(403).send({ reason: "adminRequired" });
      const result = await withdrawPrecheckWaiver(
        db,
        tenantId,
        who,
        req.params.id,
        req.params.waiver,
      );
      return reply
        .code(result.status)
        .send("body" in result ? result.body : undefined);
    },
  );
  app.post<{ Params: { id: string; revision: number } }>(
    "/api/change-sets/:id/previews/:revision/emergency",
    {
      schema: {
        params: {
          type: "object",
          properties: {
            id: { type: "string", format: "uuid" },
            revision: { ...integer, minimum: 1 },
          },
          required: ["id", "revision"],
        },
      },
    },
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      const who = actor(req);
      if (!("sessionHash" in who) || !hasRole(who.grants, "admin"))
        return reply.code(403).send();
      const result = await emergencyPolicy(
        who,
        req.params.id,
        req.params.revision,
      );
      return reply.code(result.status).send(result.body);
    },
  );
  function emergencyPolicy(
    who: CommitJob["actor"],
    id: string,
    revision: number,
  ) {
    return draftPolicyCheck(
      db,
      tenantId,
      who,
      id,
      revision,
      options?.checkPlannedPolicies ??
        ((writes) => {
          return writes.length
            ? Promise.reject(new Error("Policy provider unavailable"))
            : Promise.resolve({ blocked: false, findings: [] });
        }),
      options?.paths,
      "emergency",
    );
  }
  app.get("/api/versions", async (req, reply) => {
    const result = await scopedDeploymentRead(
      db,
      tenantId,
      actor(req),
      async (trx, grants) => {
        const versions = await versionList(trx, tenantId);
        const commits = await readableCommitSets(trx, tenantId, grants);
        const badges = await deploymentBadges(trx, tenantId, grants);
        const history = await emergencyHistory(trx, tenantId, grants);
        // A reader sees a Version whose Commit they see in the audit log or
        // whose Deployment they see. Numbers stay global, so gaps show.
        const visible = versions.filter(
          (v) =>
            !commits ||
            v.setId === null ||
            commits.has(v.setId) ||
            badges.has(v.number),
        );
        return visible.map((v) => ({
          ...v,
          ...(history.has(v.number) && {
            emergencyReview: history.get(v.number),
          }),
          deployments: badges.get(v.number) ?? [],
        }));
      },
    );
    return reply
      .header("Cache-Control", "no-store")
      .code(result.status)
      .send(result.body);
  });
  app.get<{ Params: { number: number } }>(
    "/api/versions/:number/export",
    {
      schema: {
        params: {
          type: "object",
          required: ["number"],
          properties: { number: integer },
        },
      },
    },
    async (req, reply) => {
      const response = await exportVisibleVersion(
        db,
        tenantId,
        actor(req),
        req.params.number,
      );
      if (!response.body) return reply.code(response.status).send();
      const result = response.body;
      return reply
        .header(
          "Content-Disposition",
          `attachment; filename="nsgfw-v${String(result.version)}.json"`,
        )
        .send(result);
    },
  );
  app.get<{ Querystring: { from: number; to: number } }>(
    "/api/versions/compare",
    {
      schema: {
        querystring: {
          type: "object",
          required: ["from", "to"],
          properties: { from: integer, to: integer },
        },
      },
    },
    async (req, reply) => {
      const result = await compareVisibleVersions(
        db,
        tenantId,
        actor(req),
        req.query.from,
        req.query.to,
      );
      return reply
        .header("Cache-Control", "no-store")
        .code(result.status)
        .send(result.body);
    },
  );
  const historyParams = {
    type: "object",
    required: ["version", "action"],
    properties: { version: integer, action: { enum: ["restore", "revert"] } },
  };
  type HistoryParams = { version: number; action: HistoryAction };
  app.get<{ Params: HistoryParams }>(
    "/api/versions/:version/:action",
    { schema: { params: historyParams } },
    async (req, reply) => {
      if (!hasRole(actor(req).grants, "editor"))
        return reply.code(403).send({ reason: "editorRequired" });
      const result = await historyDraft(
        db,
        tenantId,
        actor(req),
        req.params.version,
        req.params.action,
        undefined,
        options.toolSubnetIds,
      );
      return reply.code(result.status).send(result.body);
    },
  );
  app.post<{ Params: HistoryParams; Body: HistorySelection }>(
    "/api/versions/:version/:action",
    {
      schema: {
        params: historyParams,
        body: {
          type: "object",
          required: ["head", "zoneIds"],
          additionalProperties: false,
          properties: {
            head: integer,
            folders: {
              type: "object",
              additionalProperties: { enum: ["restore", "leave"] },
            },
            zoneIds: {
              type: "array",
              uniqueItems: true,
              items: { type: "string", minLength: 1 },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const result = await historyDraft(
        db,
        tenantId,
        actor(req),
        req.params.version,
        req.params.action,
        req.body,
        options.toolSubnetIds,
      );
      return reply.code(result.status).send(result.body);
    },
  );
  app.post<{
    Params: { id: string };
    Body: {
      approvalKey?: string;
      decision: Decision;
      revision: number;
      comment?: string;
      handoverKey?: string;
      handoverConfirmationId?: string;
    };
  }>(
    "/api/change-sets/:id/decision",
    {
      schema: {
        params: {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string", format: "uuid" } },
        },
        body: {
          type: "object",
          additionalProperties: false,
          required: ["decision", "revision"],
          properties: {
            approvalKey: { type: "string", pattern: "^[0-9a-f]{64}$" },
            decision: { enum: ["submit", "approve", "reject", "withdraw"] },
            revision: integer,
            comment: { type: "string", maxLength: 2000 },
            handoverConfirmationId: { type: "string", format: "uuid" },
            handoverKey: { type: "string", pattern: "^[0-9a-f]{64}$" },
          },
        },
      },
    },
    async (req, reply) => {
      const who = actor(req);
      if (req.body.decision === "approve" && !("sessionHash" in who))
        return reply.code(403).send();
      if (req.body.decision !== "approve" && !hasRole(who.grants, "editor"))
        return reply.code(403).send({ reason: "editorRequired" });
      let evidence;
      if (req.body.decision === "submit") {
        const policy = await draftPolicyCheck(
          db,
          tenantId,
          who,
          req.params.id,
          req.body.revision,
          options.checkPlannedPolicies ??
            ((writes) =>
              writes.length
                ? Promise.reject(new Error("Policy provider unavailable"))
                : Promise.resolve({ blocked: false, findings: [] })),
          options.paths,
          "submit",
        );
        if (policy.status !== 200) return reply.code(policy.status).send();
        evidence = policy.evidence;
        if (policy.body?.blocked)
          return reply.code(409).send({ reason: "policyDenied" });
      }
      const result = await decideReview(
        db,
        tenantId,
        who,
        req.params.id,
        req.body.revision,
        req.body.decision,
        req.body.comment ?? "",
        evidence,
        options.readWriterEvidence,
        req.body.handoverKey,
        req.body.handoverConfirmationId,
        req.body.approvalKey,
      );
      if ("body" in result) return reply.code(result.status).send(result.body);
      if (!("sessionHash" in who)) return reply.code(result.status).send();
      return replyToCriticalChange(
        req,
        reply,
        who.sessionHash,
        prepareStepUp,
        result,
      );
    },
  );
  app.get<{ Params: { id: string; revision: number } }>(
    "/api/change-sets/:id/previews/:revision/terraform",
    {
      schema: {
        params: {
          type: "object",
          required: ["id", "revision"],
          properties: {
            id: { type: "string", format: "uuid" },
            revision: { ...integer, minimum: 1 },
          },
        },
      },
    },
    async (req, reply) => {
      const result = await changeSetTerraformRoots(
        db,
        tenantId,
        actor(req),
        req.params.id,
        req.params.revision,
      );
      return reply
        .header("Cache-Control", "no-store")
        .code(result.status)
        .send("body" in result ? result.body : undefined);
    },
  );
  app.get<{ Params: { id: string; revision: number } }>(
    "/api/change-sets/:id/previews/:revision/handover",
    {
      schema: {
        params: {
          type: "object",
          required: ["id", "revision"],
          properties: {
            id: { type: "string", format: "uuid" },
            revision: { ...integer, minimum: 1 },
          },
        },
      },
    },
    async (req, reply) => {
      const result = await readHandover(
        db,
        tenantId,
        actor(req),
        req.params.id,
        req.params.revision,
        options.readWriterEvidence,
      );
      return reply
        .header("Cache-Control", "no-store")
        .code(result.status)
        .send("body" in result ? result.body : undefined);
    },
  );
  app.get("/api/versions/emergency-reviews", async (req, reply) => {
    const result = await emergencyReviews(db, tenantId, actor(req));
    return reply
      .header("Cache-Control", "no-store")
      .code(result.status)
      .send(result.body);
  });
  app.post<{
    Params: { version: number };
    Body: {
      decision: "approve" | "reject";
      comment: string;
      reviewKey: string;
    };
  }>(
    "/api/versions/:version/emergency-review",
    {
      schema: {
        params: {
          type: "object",
          required: ["version"],
          properties: { version: integer },
        },
        body: {
          type: "object",
          additionalProperties: false,
          required: ["decision", "reviewKey", "comment"],
          properties: {
            decision: { enum: ["approve", "reject"] },
            reviewKey: { type: "string", pattern: "^[0-9a-f]{64}$" },
            comment: { type: "string", maxLength: 2000 },
          },
        },
      },
    },
    async (req, reply) => {
      const who = actor(req);
      if (!("sessionHash" in who)) return reply.code(403).send();
      const result = await decideEmergency(
        db,
        tenantId,
        who,
        req.params.version,
        req.body.decision,
        req.body.comment,
        req.body.reviewKey,
        options.toolSubnetIds ?? [],
      );
      if (result.status === 428)
        return replyToCriticalChange(
          req,
          reply,
          who.sessionHash,
          prepareStepUp,
          { status: 428, intent: { refreshForEmergency: true } },
        );
      return reply.code(result.status).send(result.body);
    },
  );
  app.get("/api/me/inbox", async (req, reply) => {
    const result = await personalInbox(db, tenantId, actor(req));
    return reply
      .header("Cache-Control", "no-store")
      .code(result.status)
      .send(result.body);
  });
  app.get("/api/change-sets/reviews", async (req, reply) => {
    const result = await reviewInbox(db, tenantId, actor(req));
    return reply
      .header("Cache-Control", "no-store")
      .code(result.status)
      .send(result.body);
  });
  app.get("/api/instance/approval", async () => ({
    level: await approvalLevel(db),
    chosen: await approvalChosen(db, tenantId),
  }));
  app.put<{ Body: { scope: string; level: ApprovalLevel | null } }>(
    "/api/access/approval-level",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["scope", "level"],
          properties: {
            scope: { type: "string", minLength: 1 },
            level: { enum: ["none", "approver", "four-eyes", null] },
          },
        },
      },
    },
    async (req, reply) => {
      const who = actor(req);
      if (!("sessionHash" in who)) return reply.code(403).send();
      const result = await setScopedLevel(
        db,
        tenantId,
        who,
        req.body.scope,
        req.body.level,
      );
      return replyToCriticalChange(
        req,
        reply,
        who.sessionHash,
        prepareStepUp,
        result,
      );
    },
  );
  app.put<{ Body: { level: ApprovalLevel } }>(
    "/api/instance/approval",
    {
      schema: {
        body: {
          type: "object",
          required: ["level"],
          additionalProperties: false,
          properties: { level: { enum: ["four-eyes", "approver", "none"] } },
        },
      },
    },
    async (req, reply) => {
      const who = actor(req);
      if (!("sessionHash" in who)) return reply.code(403).send();
      const result = await setApprovalLevel(db, req.body.level, tenantId, who);
      return replyToCriticalChange(
        req,
        reply,
        who.sessionHash,
        prepareStepUp,
        result,
      );
    },
  );
  app.get("/api/change-sets/schedule-notices", async (req, reply) =>
    reply
      .header("Cache-Control", "no-store")
      .send(await scheduleNotices(db, tenantId, actor(req).id)),
  );
  app.delete<{ Params: { id: string; schedule: string } }>(
    "/api/change-sets/:id/schedule/:schedule",
    {
      schema: {
        params: {
          type: "object",
          properties: {
            id: { type: "string", format: "uuid" },
            schedule: { type: "string", format: "uuid" },
          },
          required: ["id", "schedule"],
        },
      },
    },
    async (req, reply) =>
      reply
        .code(
          await cancelSchedule(
            db,
            tenantId,
            actor(req),
            req.params.id,
            req.params.schedule,
          ),
        )
        .send(),
  );
  const commitBody = {
    type: "object",
    additionalProperties: false,
    required: ["setId", "token", "revision", "description"],
    properties: {
      emergency: {
        type: "object",
        required: ["reason", "reviewKey", "waivers"],
        additionalProperties: false,
        properties: {
          reason: { type: "string", pattern: "\\S", maxLength: 2000 },
          reviewKey: { type: "string", pattern: "^[0-9a-f]{64}$" },
          waivers: {
            type: "object",
            propertyNames: { pattern: "^[0-9a-f]{64}$" },
            additionalProperties: {
              type: "string",
              pattern: "\\S",
              maxLength: 2000,
            },
          },
        },
      },
      schedule: {
        type: "object",
        additionalProperties: false,
        required: ["at"],
        properties: {
          at: { type: "string", format: "date-time" },
          previousId: { type: "string", format: "uuid" },
        },
      },
      setId: { type: "string", format: "uuid" },
      token: { type: "string", minLength: 1, maxLength: 512 },
      revision: { ...integer, minimum: 1 },
      description: {
        type: "string",
        minLength: 1,
        maxLength: 2000,
        pattern: "\\S",
      },
      ticket: { type: "string", maxLength: 256 },
      handoverConfirmationId: { type: "string", format: "uuid" },
      toolPathConfirmation: {
        type: "object",
        additionalProperties: false,
        required: ["reviewKey", "reason"],
        properties: {
          reviewKey: { type: "string", pattern: "^[0-9a-f]{64}$" },
          reason: { type: "string", maxLength: 2000, pattern: "\\S" },
        },
      },
      terraformConfirmations: {
        type: "array",
        maxItems: 200,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["environmentId", "root", "reviewed"],
          properties: {
            environmentId: { type: "string", format: "uuid" },
            root: { type: "string", minLength: 1, maxLength: 1024 },
            reviewed: { type: "string", pattern: "^[0-9a-f]{64}$" },
          },
        },
      },
    },
  };
  type PublicationBody = CommitRequest & { schedule?: ScheduleTime };
  const publish = async (
    req: FastifyRequest<{ Body: PublicationBody }>,
    reply: FastifyReply,
  ) => {
    if ((await recoveryStatus(db)).mode !== "normal")
      return reply.code(409).send({ reason: "recoveryGateClosed" });
    let emergencyEvidence;
    if (req.body.emergency) {
      const who = actor(req);
      if (!("sessionHash" in who)) return reply.code(403).send();
      const replay = await lockedReceipt(db, tenantId, who.id, req.body);
      if (replay) return reply.code(replay.status).send(replay.body);
      if (!hasRole(who.grants, "admin")) return reply.code(403).send();
      const policy = await emergencyPolicy(
        who,
        req.body.setId,
        req.body.revision,
      );
      if (!policy.emergency || policy.token !== req.body.token) {
        const raced = await lockedReceipt(db, tenantId, who.id, req.body);
        if (raced) return reply.code(raced.status).send(raced.body);
        return reply.code(policy.status === 200 ? 409 : policy.status).send();
      }
      emergencyEvidence = policy.emergency;
    }
    if (running.size >= 2)
      return reply
        .header("Retry-After", "1")
        .code(503)
        .send({ reason: "busy" });
    const { schedule, ...request } = req.body;
    const job: CommitJob = {
      url: databaseUrlForWorker(db),
      actor: actor(req),
      request,
      ...(schedule && { schedule }),
      ...(emergencyEvidence && { emergencyEvidence }),
      readWriters: !!options.readWriterEvidence,
      settings: {
        tenantId,
        accessContact: options.accessContact,
        publicOrigin: options.origin,
        ...(options.paths && { paths: options.paths }),
        ...(options.toolClientId && { toolClientId: options.toolClientId }),
        ...(options.toolSubnetIds && {
          toolSubnetIds: options.toolSubnetIds,
        }),
      },
    };
    const worker = new Worker(
      new URL("../dist/commit-worker.js", import.meta.url),
      { execArgv: [], workerData: job },
    );
    running.add(worker);
    worker.once("exit", () => running.delete(worker));
    const result = await new Promise<CommitResult>((resolve, reject) => {
      worker.on(
        "message",
        (
          message:
            | CommitResult
            | { writerTarget: WriterTarget }
            | { resources: PrecheckResource[]; context: PrecheckContext },
        ) => {
          if ("writerTarget" in message) {
            void options.readWriterEvidence?.(message.writerTarget).then(
              (evidence) => {
                worker.postMessage(evidence);
              },
              () => {
                worker.postMessage([]);
              },
            );
            return;
          }
          if (!("resources" in message)) {
            resolve(message);
            return;
          }
          const check = options.commitPrecheck;
          if (!check) {
            worker.postMessage("Deployment read transport unavailable.");
            return;
          }
          void check(message.resources, message.context).then(
            (failure) => {
              worker.postMessage(failure);
            },
            () => {
              worker.postMessage("Deployment pre-check unavailable.");
            },
          );
        },
      );
      worker.once("error", reject);
      worker.once("exit", () => {
        reject(new Error("Commit worker stopped before returning a Version."));
      });
    });
    const who = job.actor;
    if (result.status === 428 && "sessionHash" in who)
      return replyToCriticalChange(req, reply, who.sessionHash, prepareStepUp, {
        status: 428,
        intent: { refreshForEmergency: true },
      });
    if (result.status === 503) reply.header("Retry-After", "1");
    return reply.code(result.status).send(result.body);
  };
  // Distinct routes prevent an older replica from stripping a modifier and publishing normally.
  for (const mode of ["immediate", "schedule", "emergency"] as const) {
    app.post<{ Body: PublicationBody }>(
      mode === "immediate" ? "/api/versions" : "/api/versions/" + mode,
      {
        schema: {
          body: {
            ...commitBody,
            required:
              mode === "immediate"
                ? commitBody.required
                : [...commitBody.required, mode],
            properties: {
              ...commitBody.properties,
              schedule: mode === "schedule" && commitBody.properties.schedule,
              emergency:
                mode === "emergency" && commitBody.properties.emergency,
            },
          },
        },
      },
      publish,
    );
  }
}
