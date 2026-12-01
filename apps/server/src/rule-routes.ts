import { recoveryDifferences } from "./recovery-differences.js";
import { ruleWorkspaceEncoder } from "./rule-workspace-json.js";
import type { PrepareStepUp } from "./step-up.js";
import { acceptsOrigin, type ResolvePrincipal } from "./api-principal.js";
import { Worker } from "node:worker_threads";
import {
  ruleWorkspace,
  recoveryStatus,
  refreshImport,
  type ImportChoice,
  personalPreviewSummary,
  personalPreview,
  readConflicts,
  resolveConflict,
  editingElsewhere,
  scopedRead,
  type Resolution,
  databaseUrlForWorker,
  zoneRules,
} from "@nsgfw/db";
import type { WarningJob } from "./rule-warning-worker.js";
import { changeSetRoutes } from "./change-set-routes.js";
import { flowRoutes } from "./flow-routes.js";
import { startPreviewPool } from "./preview-pool.js";
import { hasRole } from "@nsgfw/model/access";
import type { AccessActor } from "@nsgfw/db";
import type { AccessGrant } from "@nsgfw/model/access";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { SessionOptions } from "./session-routes.js";
import { defaultRuleWriteLimit } from "./config.js";
import { adminRoutes } from "./admin-routes.js";
import { auditRoutes } from "./audit-routes.js";
import { versionRoutes } from "./version-routes.js";
import { deploymentRoutes } from "./deployment-routes.js";
import type { ZoneOnboardingInput } from "@nsgfw/model/inventory";

/** RFC 7240 `Prefer: return=minimal`, among any other preferences. */
function prefersMinimal(header: string | string[] | undefined) {
  return [header ?? []]
    .flat()
    .flatMap((value) => value.split(","))
    .some((preference) =>
      /^return\s*=\s*"?minimal"?$/i.test(
        preference.split(";")[0]?.trim() ?? "",
      ),
    );
}

export function ruleRoutes(
  app: FastifyInstance,
  options: SessionOptions | undefined,
  session: ResolvePrincipal,
  prepareStepUp: PrepareStepUp,
) {
  app.register((scope) => {
    let stopPreview: (() => Promise<void>) | undefined;
    const warningWorkers = new Set<Worker>();
    const encodeWorkspace = ruleWorkspaceEncoder();
    // Rule writes hold a connection while assembling the workspace.
    // Leave pool capacity for authentication and Preview polling.
    const ruleWriteLimit = options?.ruleWriteLimit ?? defaultRuleWriteLimit;
    const ruleWriteQueueLimit = 20;
    let activeRuleWrites = 0;
    let closing = false;
    const waitingRuleWrites: ((admitted: boolean) => void)[] = [];
    async function acquireRuleWrite() {
      if (closing || waitingRuleWrites.length >= ruleWriteQueueLimit)
        return false;
      if (activeRuleWrites < ruleWriteLimit) {
        activeRuleWrites++;
        return true;
      }
      return new Promise<boolean>((resolve) => waitingRuleWrites.push(resolve));
    }
    scope.addHook("preClose", (done) => {
      closing = true;
      for (const wake of waitingRuleWrites.splice(0)) wake(false);
      done();
    });
    scope.addHook("onReady", (done) => {
      if (options)
        stopPreview = startPreviewPool(options.db, options.paths, {
          tenantId: options.tenantId,
          ...(options.previewWorkers !== undefined && {
            workers: options.previewWorkers,
          }),
        });
      done();
    });
    scope.addHook("onClose", async () => {
      await Promise.all(
        [...warningWorkers].map((worker) => worker.terminate()),
      );
      await stopPreview?.();
    });
    scope.addHook("onRequest", async (req, reply) => {
      if (
        req.method !== "GET" &&
        req.method !== "HEAD" &&
        (!options || !acceptsOrigin(req, options.origin))
      )
        return reply.code(403).send();
      const route = req.routeOptions.url ?? "";
      const reviewRoute = [
        "/api/me/inbox",
        "/api/change-sets/reviews",
        "/api/change-sets/:id/previews/:revision",
        "/api/change-sets/:id/decision",
      ].includes(route);
      const currentMembership =
        reviewRoute ||
        route === "/api/change-sets/:id/owner" ||
        route === "/api/change-sets/:id/take-over" ||
        route === "/api/change-sets/:id/take-over-expiry" ||
        route === "/api/change-sets/:id/dismiss" ||
        route === "/api/change-sets/:id/dismiss-expiry" ||
        (route === "/api/change-sets" &&
          (req.query as { all?: string }).all === "true") ||
        route === "/api/change-sets/:id/previews/:revision/handover" ||
        route === "/api/versions/:version/emergency-review" ||
        (req.method === "POST" && route === "/api/versions");
      const active = await session(req, currentMembership);
      if (!options || !active) return reply.code(401).send();
      if (!reviewRoute && !active.grants.length) return reply.code(403).send();
      if (
        !reviewRoute &&
        !["GET", "HEAD"].includes(req.method) &&
        req.routeOptions.url !== "/api/folders/view" &&
        !hasRole(active.grants, "editor")
      )
        return reply.code(403).send({ reason: "editorRequired" });
      authors.set(req, {
        ...active.actor,
        grants: active.grants,
      });
    });
    const authors = new WeakMap<
      FastifyRequest,
      AccessActor & { name: string; grants: AccessGrant[] }
    >();
    function actor(req: FastifyRequest) {
      const who = authors.get(req);
      if (!who) throw new Error("Missing authenticated committer");
      return who;
    }
    if (options) adminRoutes(scope, options, actor);
    else
      scope.get("/api/environments", (_req, reply) => reply.code(401).send());
    if (options)
      auditRoutes(
        scope,
        options.db,
        options.tenantId,
        (req) => actor(req).grants,
      );
    versionRoutes(scope, options, actor, prepareStepUp);
    deploymentRoutes(scope, options, actor);
    flowRoutes(scope, options, actor);
    scope.get<{ Params: { id: string } }>(
      "/api/zones/:id/rules",
      async (req, reply) => {
        if (!options) return reply.code(401).send();
        const result = await scopedRead(
          options.db,
          options.tenantId,
          actor(req),
          "viewer",
          (trx, access) =>
            zoneRules(trx, options.tenantId, access, req.params.id),
        );
        return reply
          .header("Cache-Control", "no-store")
          .code(result.status)
          .send(result.body);
      },
    );
    if (options) changeSetRoutes(scope, options, actor);
    function author(req: FastifyRequest) {
      if (!options) throw new Error("Missing Preview configuration");
      return [options.db, options.tenantId, actor(req)] as const;
    }
    scope.get("/api/change-sets/current/conflicts", async (req, reply) => {
      if (!hasRole(actor(req).grants, "editor"))
        return reply.code(403).send({ reason: "editorRequired" });
      const [db, tenant, who] = author(req);
      const result = await scopedRead(
        db,
        tenant,
        who,
        "editor",
        (trx, access) => readConflicts(trx, { tenant, id: who.id }, access),
      );
      return reply
        .header("Cache-Control", "no-store")
        .code(result.status)
        .send(result.body);
    });
    scope.post<{ Params: { id: string }; Body: Resolution }>(
      "/api/change-sets/current/conflicts/:id",
      {
        schema: {
          params: {
            type: "object",
            properties: { id: { type: "string", format: "uuid" } },
            required: ["id"],
          },
          body: {
            type: "object",
            additionalProperties: false,
            required: ["token", "revision", "choice"],
            properties: {
              token: { type: "string" },
              revision: { type: "integer", minimum: 1 },
              choice: {
                enum: ["ours", "theirs", "edit", "above", "below", "confirm"],
              },
              value: { type: "object" },
            },
          },
        },
      },
      async (req, reply) => {
        const [db, tenant] = author(req);
        const result = await resolveConflict(
          db,
          { tenant, ...actor(req) },
          req.params.id,
          req.body,
        );
        return typeof result === "number"
          ? reply.code(result).send()
          : reply.code(result.status).send(result.body);
      },
    );
    scope.get<{
      Querystring: { kind: "rule" | "object" | "zone"; id: string };
    }>(
      "/api/change-sets/overlap",
      {
        schema: {
          querystring: {
            type: "object",
            required: ["kind", "id"],
            properties: {
              kind: { enum: ["rule", "object", "zone"] },
              id: { type: "string", minLength: 1 },
            },
          },
        },
      },
      async (req, reply) => {
        if (!hasRole(actor(req).grants, "editor"))
          return reply.code(403).send({ reason: "editorRequired" });
        const [db, tenant, who] = author(req);
        const result = await scopedRead(
          db,
          tenant,
          who,
          "editor",
          (trx, access) =>
            editingElsewhere(
              trx,
              { tenant, id: who.id },
              req.query.kind,
              req.query.id,
              access,
            ),
        );
        return reply
          .header("Cache-Control", "no-store")
          .code(result.status)
          .send(result.body);
      },
    );
    scope.get("/api/change-sets/current/preview", async (req, reply) => {
      if (hasRole(actor(req).grants, "editor"))
        await refreshImport(
          ...author(req),
          undefined,
          options?.toolSubnetIds,
          options?.paths,
        );
      const result = await personalPreviewSummary(...author(req));
      return reply
        .header("Cache-Control", "no-store")
        .code(result.status)
        .send(result.body);
    });
    scope.get<{ Params: { id: string; revision: number } }>(
      "/api/change-sets/:id/previews/:revision",
      {
        schema: {
          params: {
            type: "object",
            properties: {
              id: { type: "string", format: "uuid" },
              revision: { type: "integer", minimum: 1, maximum: 2147483647 },
            },
            required: ["id", "revision"],
          },
        },
      },
      async (req, reply) => {
        const row = await personalPreview(
          ...author(req),
          req.params.id,
          req.params.revision,
        );
        return reply
          .header("Cache-Control", "no-store")
          .code(row.status)
          .send(row.body);
      },
    );
    async function workspace(
      req: FastifyRequest,
      edit?: Parameters<typeof ruleWorkspace>[2],
      response?: Parameters<typeof ruleWorkspace>[6],
    ) {
      const actor = authors.get(req);
      if (!options || !actor)
        throw new Error("Missing authenticated Rule workspace");
      if (
        (edit?.verb === "proposeZone" || edit?.verb === "onboard") &&
        (edit.recoverySince || edit.recoveryResourceId || edit.recoveryRevision)
      ) {
        if (!("sessionHash" in actor) || !options.recoveryResources)
          return { status: 403 } as const;
        const admin = await options.db
          .selectFrom("auth_session")
          .select("instance_admin")
          .where("session_hash", "=", actor.sessionHash)
          .where("tenant_id", "=", options.tenantId)
          .executeTakeFirst();
        if (!admin?.instance_admin) return { status: 403 } as const;
        if (!(await recoveryStatus(options.db)).since)
          return { status: 409 } as const;
        await recoveryDifferences(
          options.db,
          options.tenantId,
          actor.grants,
          options.recoveryResources,
        );
      }
      return ruleWorkspace(
        options.db,
        {
          tenant: options.tenantId,
          ...actor,
        },
        edit,
        options.toolSubnetIds,
        options.flowIdentity,
        options.readWriterEvidence,
        response,
      );
    }
    for (const path of [
      "/api/zones/:id/settings",
      "/api/instance/internal-address-space",
    ]) {
      const value = path.includes(":id")
        ? {
            type: "object",
            required: ["egressPosture", "extraPrefixes", "inheritedDefaults"],
          }
        : { type: "array", items: { type: "string" } };
      const settingsBody = {
        type: "object",
        additionalProperties: false,
        required: ["token", "value"],
        properties: { token: { type: "string" }, value },
      };
      const target = (params: { id?: string }) =>
        params.id !== undefined
          ? { verb: "zoneSettings" as const, id: params.id }
          : { verb: "internalSpace" as const };
      scope.get<{ Params: { id?: string } }>(path, async (req, reply) => {
        const result = await workspace(req, target(req.params));
        return reply
          .header("Cache-Control", "no-store")
          .code(result.status)
          .send("body" in result ? result.body : undefined);
      });
      scope.put<{
        Params: { id?: string };
        Body: { token: string; value: unknown };
      }>(path, { schema: { body: settingsBody } }, async (req, reply) => {
        const result = await workspace(req, {
          ...target(req.params),
          token: req.body.token,
          value: req.body.value,
        });
        return reply
          .header("Cache-Control", "no-store")
          .code(result.status)
          .send("body" in result ? result.body : undefined);
      });
    }
    scope.get<{ Params: { id: string } }>(
      "/api/zones/:id/removal",
      async (req, reply) => {
        const result = await workspace(req, {
          verb: "inspectRemoval",
          id: req.params.id,
        });
        return reply
          .header("Cache-Control", "no-store")
          .code(result.status)
          .send("body" in result ? result.body : undefined);
      },
    );
    scope.post<{
      Params: { id: string };
      Body: {
        token: string;
        removeReferences: boolean;
        resolution?: "remove" | "forget" | "rehome";
      };
    }>(
      "/api/zones/:id/removal",
      {
        schema: {
          body: {
            type: "object",
            additionalProperties: false,
            required: ["token", "removeReferences"],
            properties: {
              token: { type: "string" },
              removeReferences: { type: "boolean" },
              resolution: {
                type: "string",
                enum: ["remove", "forget", "rehome"],
              },
            },
          },
        },
      },
      async (req, reply) => {
        const result = await workspace(req, {
          ...req.body,
          verb: "removeZone",
          id: req.params.id,
        });
        return reply
          .code(result.status)
          .send("body" in result ? result.body : undefined);
      },
    );
    const target = {
      environmentId: { type: "string", format: "uuid" },
      subnetId: { type: "string", minLength: 1, maxLength: 2048 },
    };
    const recoveryTarget = {
      recoverySince: { type: "string", format: "date-time" },
      recoveryRevision: { type: "string", pattern: "^[a-f0-9]{64}$" },
      recoveryResourceId: { type: "string", minLength: 1, maxLength: 2048 },
    };
    scope.get<{
      Querystring: Pick<
        ZoneOnboardingInput,
        | "environmentId"
        | "subnetId"
        | "importMode"
        | "preserveBehaviour"
        | "recoverySince"
        | "recoveryResourceId"
        | "recoveryRevision"
      > &
        Partial<
          Pick<
            ZoneOnboardingInput,
            "includeDns" | "egressPosture" | "nsgName" | "name"
          >
        >;
    }>(
      "/api/zones/onboarding",
      {
        schema: {
          querystring: {
            type: "object",
            required: Object.keys(target),
            properties: {
              ...target,
              ...recoveryTarget,
              name: { type: "string", maxLength: 128 },
              importMode: { enum: ["import", "empty"] },
              preserveBehaviour: { type: "boolean" },
              includeDns: { type: "boolean" },
              egressPosture: { enum: ["strict", "destination-enforced"] },
              nsgName: { type: "string", maxLength: 80 },
            },
          },
        },
      },
      async (req, reply) => {
        if (!hasRole(actor(req).grants, "editor"))
          return reply.code(403).send({ reason: "editorRequired" });
        const result = await workspace(req, {
          ...req.query,
          verb: "proposeZone",
        });
        return reply
          .header("Cache-Control", "no-store")
          .code(result.status)
          .send("body" in result ? result.body : undefined);
      },
    );
    scope.post<{ Body: ZoneOnboardingInput & { token: string } }>(
      "/api/zones/onboarding",
      {
        schema: {
          body: {
            type: "object",
            additionalProperties: false,
            required: [
              "token",
              "proposalKey",
              "environmentId",
              "subnetId",
              "name",
              "includeDns",
              "egressPosture",
            ],
            properties: {
              ...target,
              ...recoveryTarget,
              proposalKey: { type: "string" },
              token: { type: "string" },
              name: { type: "string", pattern: "\\S", maxLength: 128 },
              nsgName: { type: "string", minLength: 1, maxLength: 80 },
              importMode: { enum: ["import", "empty"] },
              preserveBehaviour: { type: "boolean" },
              includeDns: { type: "boolean" },
              egressPosture: { enum: ["strict", "destination-enforced"] },
            },
          },
        },
      },
      async (req, reply) => {
        const result = await workspace(req, { ...req.body, verb: "onboard" });
        return reply
          .code(result.status)
          .send("body" in result ? result.body : undefined);
      },
    );
    scope.post<{ Body: ImportChoice }>(
      "/api/zones/onboarding/source-decision",
      {
        schema: {
          body: {
            type: "object",
            additionalProperties: false,
            required: ["token", "zoneId", "choice"],
            properties: {
              token: { type: "string" },
              zoneId: { type: "string" },
              choice: { enum: ["reimport", "keep"] },
            },
          },
        },
      },
      async (req, reply) =>
        reply
          .code(
            await refreshImport(
              ...author(req),
              req.body,
              options?.toolSubnetIds,
              options?.paths,
            ),
          )
          .send(),
    );
    scope.post<{ Body: { token: string; zoneId: string; index: number } }>(
      "/api/zones/onboarding/acknowledgments",
      {
        schema: {
          body: {
            type: "object",
            additionalProperties: false,
            required: ["token", "zoneId", "index"],
            properties: {
              token: { type: "string" },
              zoneId: { type: "string" },
              index: { type: "integer", minimum: 0 },
            },
          },
        },
      },
      async (req, reply) => {
        const result = await workspace(req, { ...req.body, verb: "ackImport" });
        return reply
          .code(result.status)
          .send("body" in result ? result.body : undefined);
      },
    );
    type FolderCommand = Extract<
      NonNullable<Parameters<typeof ruleWorkspace>[2]>,
      { verb: "folder" }
    >;
    type FolderBody = FolderCommand extends infer T
      ? T extends FolderCommand
        ? Omit<T, "verb">
        : never
      : never;
    const id = { type: "string", minLength: 1 };
    const name = { type: "string", minLength: 1, maxLength: 256 };
    const before = {
      type: "object",
      required: ["kind", "id"],
      additionalProperties: false,
      properties: { kind: { enum: ["folder", "rule"] }, id },
    };
    scope.post<{ Body: FolderBody }>(
      "/api/folders/actions",
      {
        schema: {
          body: {
            type: "object",
            additionalProperties: false,
            required: ["token", "action"],
            properties: {
              token: { type: "string" },
              action: { enum: ["create", "rename", "remove", "move", "place"] },
              id,
              name,
              before,
              folderId: { anyOf: [id, { type: "null" }] },
              ids: { type: "array", items: id, minItems: 1, uniqueItems: true },
            },
            allOf: [
              {
                if: { properties: { action: { const: "create" } } },
                then: { required: ["name"] },
              },
              {
                if: { properties: { action: { const: "rename" } } },
                then: { required: ["id", "name"] },
              },
              {
                if: { properties: { action: { enum: ["remove", "move"] } } },
                then: { required: ["id"] },
              },
              {
                if: { properties: { action: { const: "place" } } },
                then: { required: ["ids", "folderId"] },
              },
            ],
          },
        },
      },
      async (req, reply) => {
        const result = await workspace(req, { ...req.body, verb: "folder" });
        return reply
          .code(result.status)
          .send("body" in result ? result.body : undefined);
      },
    );
    scope.put<{ Body: { id: string; closed: boolean } }>(
      "/api/folders/view",
      {
        schema: {
          body: {
            type: "object",
            additionalProperties: false,
            required: ["id", "closed"],
            properties: { id, closed: { type: "boolean" } },
          },
        },
      },
      async (req, reply) => {
        const result = await workspace(req, {
          ...req.body,
          verb: "folderView",
        });
        return reply
          .header("Cache-Control", "no-store")
          .code(result.status)
          .send("body" in result ? result.body : undefined);
      },
    );
    scope.get("/api/rule-base", async (req, reply) => {
      if (hasRole(actor(req).grants, "editor"))
        await refreshImport(
          ...author(req),
          undefined,
          options?.toolSubnetIds,
          options?.paths,
        );
      const result = await workspace(req);
      return reply
        .header("Cache-Control", "no-store")
        .code(result.status)
        .send("body" in result ? result.body : undefined);
    });
    scope.get<{ Params: { id: string }; Querystring: { token: string } }>(
      "/api/rules/:id/warnings",
      {
        schema: {
          querystring: {
            type: "object",
            required: ["token"],
            properties: { token: { type: "string" } },
          },
        },
      },
      async (req, reply) => {
        if (!options) return reply.code(401).send();
        if (warningWorkers.size >= 2)
          return reply.header("Retry-After", "1").code(503).send();
        const job: WarningJob = {
          url: databaseUrlForWorker(options.db),
          author: { ...actor(req), tenant: options.tenantId },
          read: {
            verb: "warnings",
            id: req.params.id,
            token: req.query.token,
            accessContact: options.accessContact,
          },
        };
        const worker = new Worker(
          new URL("../dist/rule-warning-worker.js", import.meta.url),
          { execArgv: [], workerData: job },
        );
        warningWorkers.add(worker);
        const result = await new Promise<
          Awaited<ReturnType<typeof ruleWorkspace>>
        >((resolve, reject) => {
          worker.once("message", resolve);
          worker.once("error", () => {
            reject(new Error("Rule warnings unavailable"));
          });
          worker.once("exit", () => {
            warningWorkers.delete(worker);
            reject(new Error("Rule warning worker stopped"));
          });
        });
        return reply
          .code(result.status)
          .send("body" in result ? result.body : undefined);
      },
    );
    scope.put<{
      Params: { id: string };
      Body: {
        token: string;
        verb: "create" | "edit";
        rule: unknown;
        after?: string;
      };
    }>(
      "/api/rules/:id",
      {
        schema: {
          body: {
            type: "object",
            additionalProperties: false,
            required: ["token", "verb", "rule"],
            properties: {
              token: { type: "string" },
              verb: { enum: ["create", "edit"] },
              rule: { type: "object" },
              after: { type: "string" },
            },
          },
        },
      },
      async (req, reply) => {
        if (!(await acquireRuleWrite()) || closing)
          return reply.header("Retry-After", "1").code(503).send();

        let result: Awaited<ReturnType<typeof workspace>>;
        try {
          if (reply.raw.destroyed) return;
          result = await workspace(
            req,
            { ...req.body, id: req.params.id, value: req.body.rule },
            prefersMinimal(req.headers.prefer) ? "minimal" : "full",
          );
        } finally {
          const next = waitingRuleWrites.shift();
          if (next) next(true);
          else activeRuleWrites--;
        }
        if ("minimal" in result)
          return reply
            .header("Preference-Applied", "return=minimal")
            .code(result.status)
            .send(result.body);
        if (
          result.status === 200 &&
          "body" in result &&
          "zoneNames" in result.body
        ) {
          const bytes = encodeWorkspace(result.body);
          if (bytes)
            return reply.type("application/json; charset=utf-8").send(bytes);
        }
        return reply
          .code(result.status)
          .send("body" in result ? result.body : undefined);
      },
    );
    scope.get("/api/objects/workloads", async (req, reply) => {
      const result = await workspace(req, { verb: "workloads" });
      return reply
        .code(result.status)
        .send("body" in result ? result.body : undefined);
    });
    for (const method of ["PUT", "DELETE"] as const) {
      scope.route<{
        Params: {
          collection: "addresses" | "services" | "serviceGroups";
          id: string;
        };
        Body: { token: string; verb?: "create" | "edit"; object?: unknown };
      }>({
        method,
        url: "/api/objects/:collection/:id",
        schema: {
          params: {
            type: "object",
            required: ["collection", "id"],
            properties: {
              collection: { enum: ["addresses", "services", "serviceGroups"] },
              id: { type: "string" },
            },
          },
          body: {
            type: "object",
            required:
              method === "PUT" ? ["token", "verb", "object"] : ["token"],
            additionalProperties: false,
            properties: {
              token: { type: "string" },
              verb: { enum: ["create", "edit"] },
              object: { type: "object" },
            },
          },
        },
        async handler(req, reply) {
          const action = req.method === "DELETE" ? "delete" : req.body.verb;
          if (!action || (action !== "delete" && !req.body.object))
            return reply.code(400).send();
          const result = await workspace(req, {
            ...req.params,
            token: req.body.token,
            verb: "object",
            action,
            value: req.body.object,
          });
          return reply
            .code(result.status)
            .send("body" in result ? result.body : undefined);
        },
      });
    }
    type Action = Extract<
      NonNullable<Parameters<typeof ruleWorkspace>[2]>,
      { ids: string[] }
    >;
    scope.post<{ Body: Action }>(
      "/api/rules/actions",
      {
        schema: {
          body: {
            type: "object",
            additionalProperties: false,
            required: ["token", "verb", "ids"],
            properties: {
              token: { type: "string" },
              verb: { enum: ["enable", "disable", "clone", "move", "delete"] },
              ids: {
                type: "array",
                items: { type: "string", minLength: 1 },
                uniqueItems: true,
                minItems: 1,
              },
              target: { type: "string", minLength: 1 },
              side: { enum: ["before", "after"] },
            },
            if: { properties: { verb: { const: "move" } } },
            then: { required: ["target", "side"] },
          },
        },
      },
      async (req, reply) => {
        const result = await workspace(req, req.body);
        return reply
          .code(result.status)
          .send("body" in result ? result.body : undefined);
      },
    );
    scope.delete<{ Body: { token: string } }>(
      "/api/change-sets/current",
      {
        schema: {
          body: {
            type: "object",
            required: ["token"],
            properties: { token: { type: "string" } },
          },
        },
      },
      async (req, reply) => {
        const result = await workspace(req, {
          verb: "discard",
          token: req.body.token,
        });
        return reply.code(result.status).send();
      },
    );
  });
}
