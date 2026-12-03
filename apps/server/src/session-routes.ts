import { applyHandover } from "./recovery-handover.js";
import { recoveryRoutes } from "./recovery-routes.js";
import { createHash, randomBytes } from "node:crypto";
import fastifyCookie from "@fastify/cookie";
import {
  recoveryStatus,
  instanceSettings,
  accessSession,
  resolveBearer,
  auditTransaction,
  readToolPaths,
  setToolPaths,
  expiryReport,
  claimExpiryProposal,
  claimInventoryProposal,
  expiryNoticesFor,
  expiryProposalsFor,
  endSession,
  replaceSession,
  startLogin,
  takeLogin,
  type StepUpIntent,
  type openDatabase,
  type Preferences,
} from "@nsgfw/db";
import type {
  FastifyError,
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
} from "fastify";
import type { IdentityProvider } from "./identity.js";
import { adminToolPathsSchema, type ToolPath } from "@nsgfw/model";
import type { EnvironmentAccess } from "@nsgfw/azure";
import { inventoryRoutes } from "./inventory-routes.js";
import { accessRoutes } from "./access-routes.js";
import { accessRoles, hasRole } from "@nsgfw/model/access";
import { recordFailedRequest } from "./audit-routes.js";
import { auditCollectionRoutes } from "./audit-collection-routes.js";
import { environmentRoutes } from "./environment-routes.js";
import { ruleRoutes } from "./rule-routes.js";

import type { entraBearerVerifier } from "./bearer.js";
import {
  acceptsOrigin,
  browserOnly,
  bearerPrincipals,
  type ResolvePrincipal,
} from "./api-principal.js";

import { type PrepareStepUp } from "./step-up.js";

export interface SessionOptions {
  /** Preview worker threads in this API process. Unset derives it from the CPU limit. */
  previewWorkers?: number;
  /** Rule PUTs this API process admits at once. Unset admits four. */
  ruleWriteLimit?: number;
  git?: import("@nsgfw/git").RepositoryWriter;
  certificatePath?: string;
  readWriterEvidence?: import("@nsgfw/model").ReadWriterEvidence;
  checkPlannedPolicies?: import("@nsgfw/db").CheckPlannedPolicies;
  recoveryArm?: Pick<
    ReturnType<typeof import("@nsgfw/azure").deploymentArm>,
    "handover"
  >;
  recoveryResources?: (
    subscriptions: string[],
  ) => Promise<Record<string, unknown>[]>;
  verifyBearer?: ReturnType<typeof entraBearerVerifier>;
  paths?: readonly ToolPath[];
  flows?: import("@nsgfw/model").FlowReader;
  flowIdentity?: string;
  toolClientId?: string;
  toolSubnetIds?: readonly string[];
  azure?: EnvironmentAccess;
  commitPrecheck?: import("@nsgfw/db").DeploymentPrecheck;
  db: ReturnType<typeof openDatabase>;
  origin: string;
  tenantId: string;
  accessContact: string;
  identityProvider: IdentityProvider;
}

function publicRecovery({
  mode,
  since,
  reason,
  checkedAt,
}: Awaited<ReturnType<typeof recoveryStatus>>) {
  return { mode, since, reason, checkedAt };
}

const loginCookie = "__Host-nsgfw-login";
const sessionCookie = "__Host-nsgfw-session";
const cookieOptions = {
  path: "/",
  secure: true,
  httpOnly: true,
  sameSite: "lax",
} as const;

const random = () => randomBytes(32).toString("base64url");
const digest = (value: string) =>
  createHash("sha256").update(value).digest("base64url");

function cookieHash(request: FastifyRequest, name: string) {
  const value = request.cookies[name];
  return value && /^[A-Za-z0-9_-]{43}$/.test(value) ? digest(value) : undefined;
}

const stepUpCookie = (state: string) => loginCookie + "-" + state;
function stepUpBrowser(request: FastifyRequest, state: string) {
  const session = cookieHash(request, sessionCookie);
  const browser = cookieHash(request, stepUpCookie(state));
  return session && browser && digest(session + browser);
}

function validPreferences(body: unknown): body is Preferences {
  return (
    typeof body === "object" &&
    body !== null &&
    Object.keys(body).length === 2 &&
    "language" in body &&
    (body.language === "en" || body.language === "de") &&
    "theme" in body &&
    (body.theme === "light" || body.theme === "dark")
  );
}

const loneSurrogate =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
function wellFormed(value: unknown): boolean {
  if (typeof value === "string") return !loneSurrogate.test(value);
  if (!value || typeof value !== "object") return true;
  return Object.entries(value).every(
    ([key, item]) => !loneSurrogate.test(key) && wellFormed(item),
  );
}

export async function sessionRoutes(
  app: FastifyInstance,
  options?: SessionOptions,
) {
  await app.register(fastifyCookie);
  app.addHook("onRequest", (_request, reply, done) => {
    reply
      .header("Cache-Control", "no-store")
      .header("Referrer-Policy", "no-referrer");
    done();
  });
  // A lone UTF-16 surrogate is valid JSON, but PostgreSQL jsonb refuses it.
  app.addHook("preValidation", async (request, reply) => {
    if (!wellFormed(request.body)) return reply.code(400).send();
  });
  app.setErrorHandler<FastifyError>((error, _request, reply) => {
    // PostgreSQL text and jsonb refuse U+0000 (22021, 22P05), timestamptz a
    // date-time outside its range such as year 0000 (22008): the request
    // carried it, so it is a bad request, not a server fault.
    const code = (error as { code?: unknown }).code;
    if (code === "22021" || code === "22P05" || code === "22008")
      return reply.code(400).send();
    const status = error.statusCode ?? 500;
    return reply.code(status >= 400 && status < 500 ? status : 500).send();
  });
  const redirectUri = options && options.origin + "/auth/callback";
  const sameOrigin = (request: FastifyRequest) =>
    Boolean(options && request.headers.origin === options.origin);

  const auditActors = new WeakMap<
    FastifyRequest,
    { id: string; name: string; admin: boolean }
  >();
  app.addHook("onSend", async (request, reply, payload) => {
    const who = auditActors.get(request);
    const path = request.routeOptions.url;
    const readOnly = ["GET", "HEAD", "OPTIONS"].includes(request.method);
    if (
      options &&
      who &&
      path &&
      bearerPrincipals.has(request) &&
      reply.statusCode === 403 &&
      (readOnly || path === "/api/environments/check")
    ) {
      auditActors.delete(request);
      await auditTransaction(options.db, (_trx, record) => {
        record({
          tenantId: options.tenantId,
          actorId: who.id,
          actor: who.name,
          kind: "denied",
          action: "apiAccessDenied",
          subject: request.method + " " + path,
          reason: "Access denied",
          result: "HTTP 403",
          scopes: ["instance"],
        });
      });
    }
    if (
      options &&
      who &&
      path?.startsWith("/api/") &&
      path !== "/api/environments/check" &&
      !readOnly &&
      reply.statusCode >= 400
    ) {
      auditActors.delete(request);
      await recordFailedRequest(
        options.db,
        options.tenantId,
        who,
        request,
        path,
        reply.statusCode,
        payload,
      );
    }
    return payload;
  });
  async function session(
    request: FastifyRequest,
    preferences?: Preferences,
    currentMembership = false,
  ) {
    const hash = cookieHash(request, sessionCookie);
    if (!options || !hash) return undefined;
    const active = await accessSession(
      options.db,
      options.tenantId,
      hash,
      preferences,
      options.identityProvider.directory?.groups,
      currentMembership,
    );
    if (
      active &&
      !active.instanceAdmin &&
      (await recoveryStatus(options.db)).mode !== "normal"
    )
      return undefined;
    if (active?.objectId)
      auditActors.set(request, {
        id: active.objectId,
        name: active.displayName,
        admin: hasRole(active.grants, "admin", ["instance"]),
      });
    return active;
  }

  app.addHook("onRequest", async (req, reply) => {
    const header = req.headers.authorization;
    if (header === undefined) return;
    const match = /^Bearer ([^ ]+)$/i.exec(header);
    const actor =
      match?.[1] &&
      (await options?.verifyBearer?.(match[1]).catch(() => undefined));
    if (!options || !actor || actor.tenantId !== options.tenantId)
      return reply.header("WWW-Authenticate", "Bearer").code(401).send();
    const { grants, retryAfter } = await resolveBearer(
      options.db,
      actor,
      options.identityProvider.directory?.groups,
    );
    if (!grants.length) {
      if (retryAfter)
        return reply.header("Retry-After", String(retryAfter)).code(429).send();
      return reply.code(403).send();
    }
    auditActors.set(req, {
      id: actor.id,
      name: actor.name,
      admin: hasRole(grants, "admin", ["instance"]),
    });
    bearerPrincipals.set(req, { actor, grants });
    // Recovery mode refuses bearer tokens except InstanceAdmin. The refusal
    // comes after the actor is known, so it is audited like any denial.
    if (
      !actor.instanceAdmin &&
      (await recoveryStatus(options.db)).mode !== "normal"
    )
      return reply.code(403).send();
    if (browserOnly(req.routeOptions.url ?? "", req.method))
      return reply.code(403).send();
  });
  const principal: ResolvePrincipal = async (request, currentMembership) => {
    const bearer = bearerPrincipals.get(request);
    if (bearer) return bearer;
    const active = await session(request, undefined, currentMembership);
    if (!active) return undefined;
    return {
      actor: {
        id: active.objectId,
        name: active.displayName,
        sessionHash: active.sessionHash,
      },
      grants: active.grants,
    };
  };
  async function prepareLogin(
    reply: FastifyReply,
    stepUp?: {
      sessionHash: string;
      intent: StepUpIntent;
    },
  ) {
    if (!options || !redirectUri) throw new Error("Sign-in unavailable");
    const browser = random();
    const state = (stepUp ? "s." : "") + random();
    const nonce = random();
    const verifier = random();
    const location = await options.identityProvider.authorizationUrl({
      redirectUri,
      state,
      nonce,
      codeChallenge: digest(verifier),
      ...(stepUp && { stepUp: true }),
    });
    await startLogin(options.db, {
      browser_hash: stepUp
        ? digest(stepUp.sessionHash + digest(browser))
        : digest(browser),
      state_hash: digest(state),
      nonce,
      code_verifier: verifier,
      ...(stepUp && { step_up_intent: JSON.stringify(stepUp.intent) }),
    });
    reply.setCookie(stepUp ? stepUpCookie(state) : loginCookie, browser, {
      ...cookieOptions,
      maxAge: 600,
    });
    return { location, state };
  }

  const stepUp: PrepareStepUp = (reply, sessionHash, intent) =>
    prepareLogin(reply, { sessionHash, intent });
  accessRoutes(app, options, principal, stepUp);
  ruleRoutes(app, options, principal, stepUp);
  auditCollectionRoutes(app, options, principal);
  inventoryRoutes(app, options, principal);

  app.get("/api/instance/recovery", async (request, reply) => {
    if (!options) return reply.code(503).send();
    const status = await recoveryStatus(options.db);
    return (await session(request))?.instanceAdmin
      ? status
      : publicRecovery(status);
  });
  recoveryRoutes(app, options, session, stepUp);
  app.get("/api/instance/tool-paths", async (request, reply) => {
    const active = await principal(request);
    if (!options || !active) return reply.code(401).send();
    if (!hasRole(active.grants, "admin", ["instance"]))
      return reply.code(403).send();
    return {
      deployment: options.paths ?? [],
      ownSubnetIds: options.toolSubnetIds ?? [],
      ...(await readToolPaths(options.db, options.tenantId)),
    };
  });
  app.put("/api/instance/tool-paths", async (request, reply) => {
    if (!options || !acceptsOrigin(request, options.origin))
      return reply.code(403).send();
    const active = await principal(request);
    if (!active) return reply.code(401).send();
    if (!hasRole(active.grants, "admin", ["instance"]))
      return reply.code(403).send();
    const parsed = adminToolPathsSchema.safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send({ reason: "invalidToolPaths" });
    const result = await setToolPaths(
      options.db,
      options.tenantId,
      active.actor,
      parsed.data.revision,
      parsed.data.additions,
    );
    return reply.code(result.status).send(result.body);
  });

  app.get("/api/instance/rule-expiry", async (request, reply) => {
    const active = await principal(request);
    if (!active || !options) return reply.code(401).send();
    if (!hasRole(active.grants, "admin", ["instance"]))
      return reply.code(403).send();
    return expiryReport(options.db, options.tenantId);
  });
  app.get("/api/me/rule-expiry/proposals", async (request, reply) => {
    const active = await principal(request);
    if (!active || !options) return reply.code(401).send();
    reply.header("Cache-Control", "no-store");
    return expiryProposalsFor(options.db, options.tenantId, active.actor);
  });
  app.post<{ Params: { id: string } }>(
    "/api/instance/rule-expiry/:id/claim",
    {
      schema: {
        params: {
          type: "object",
          properties: { id: { type: "string", format: "uuid" } },
          required: ["id"],
        },
      },
    },
    async (request, reply) => {
      if (!options || !acceptsOrigin(request, options.origin))
        return reply.code(403).send();
      const active = await principal(request, true);
      if (!active) return reply.code(401).send();
      if (!hasRole(active.grants, "editor")) return reply.code(403).send();
      const status = await claimExpiryProposal(
        options.db,
        options.tenantId,
        active.actor,
        request.params.id,
      );
      return reply
        .code(status)
        .send(status === 200 ? { setId: request.params.id } : undefined);
    },
  );
  app.post<{ Params: { id: string } }>(
    "/api/instance/inventory-adopt/:id/claim",
    {
      schema: {
        params: {
          type: "object",
          properties: { id: { type: "string", format: "uuid" } },
          required: ["id"],
        },
      },
    },
    async (request, reply) => {
      if (!options || !acceptsOrigin(request, options.origin))
        return reply.code(403).send();
      const active = await principal(request, true);
      if (!active) return reply.code(401).send();
      if (!hasRole(active.grants, "editor")) return reply.code(403).send();
      const status = await claimInventoryProposal(
        options.db,
        options.tenantId,
        active.actor,
        request.params.id,
      );
      return reply
        .code(status)
        .send(status === 200 ? { setId: request.params.id } : undefined);
    },
  );
  app.get("/api/me/rule-expiry", async (request, reply) => {
    const active = await principal(request);
    if (!active || !options) return reply.code(401).send();
    return expiryNoticesFor(options.db, options.tenantId, active.actor);
  });

  environmentRoutes(
    app,
    options?.azure && { ...options, azure: options.azure },
    async (request) => {
      if (
        request.method !== "GET" &&
        request.method !== "HEAD" &&
        (!options || !acceptsOrigin(request, options.origin))
      )
        return 403;
      const active = await principal(request);
      if (!active) return 401;
      if (!hasRole(active.grants, "admin", ["instance"])) return 403;
      return active.actor;
    },
  );

  app.get("/api/session", async (request) => {
    const active = await session(request, undefined, true);
    if (!options || !active) {
      const recovery = options && (await recoveryStatus(options.db));
      return {
        status: "signed-out",
        signInAvailable: Boolean(options),
        ...(options &&
          recovery &&
          recovery.mode !== "normal" && {
            recovery: publicRecovery(recovery),
            accessContact: (
              await instanceSettings(
                options.db,
                options.tenantId,
                options.accessContact,
              )
            ).accessContact,
          }),
      };
    }
    const { displayName, preferences } = active;
    if (!preferences)
      return {
        status: "no-access",
        displayName,
        accessContact: (
          await instanceSettings(
            options.db,
            options.tenantId,
            options.accessContact,
          )
        ).accessContact,
      };
    const recovery = active.instanceAdmin && (await recoveryStatus(options.db));
    return {
      status: "signed-in",
      ...(recovery && recovery.mode === "recovery" && { recovery }),
      displayName,
      role: active.instanceAdmin
        ? "InstanceAdmin"
        : accessRoles.findLast((role) => hasRole(active.grants, role)),
      freshUntil: active.freshUntil,
      ...(!active.instanceAdmin && { grants: active.grants }),
      preferences,
    };
  });

  app.get(
    "/auth/login",
    { exposeHeadRoute: false },
    async (_request, reply) => {
      if (!options || !redirectUri) return reply.code(503).send();
      let location: string;
      try {
        ({ location } = await prepareLogin(reply));
      } catch {
        return reply.code(503).send();
      }
      return reply.redirect(location);
    },
  );

  app.get<{
    Querystring: { code?: unknown; state?: unknown; error?: unknown };
  }>("/auth/callback", { exposeHeadRoute: false }, async (request, reply) => {
    if (!options || !redirectUri) return reply.code(503).send();
    const { state, code, error } = request.query;
    if (typeof state !== "string" || !/^(?:s\.)?[A-Za-z0-9_-]{43}$/.test(state))
      return reply.code(400).send();
    const stepUp = state.startsWith("s.");
    const previousHash = cookieHash(request, sessionCookie);
    const browser = stepUp
      ? stepUpBrowser(request, state)
      : cookieHash(request, loginCookie);
    const finish = (result: "done" | "failed" | "claim") =>
      reply.redirect("/#/step-up/" + state + "/" + result);
    const fail = (status: number) =>
      stepUp ? finish("failed") : reply.code(status).send();
    if (!browser) return fail(400);
    const attempt = await takeLogin(options.db, browser, digest(state));
    if (!attempt || stepUp !== Boolean(attempt.step_up_intent))
      return fail(400);
    reply.clearCookie(
      stepUp ? stepUpCookie(state) : loginCookie,
      cookieOptions,
    );
    if (error !== undefined || typeof code !== "string" || !code)
      return fail(400);

    let principal: Awaited<ReturnType<IdentityProvider["redeem"]>>;
    try {
      principal = await options.identityProvider.redeem({
        redirectUri,
        state,
        code,
        codeVerifier: attempt.code_verifier,
        nonce: attempt.nonce,
      });
    } catch {
      return fail(401);
    }
    if (principal.tenantId !== options.tenantId) return fail(401);
    const token = random();
    const result = await replaceSession(
      options.db,
      previousHash,
      {
        session_hash: digest(token),
        tenant_id: principal.tenantId,
        object_id: principal.objectId,
        display_name: principal.displayName,
        instance_admin: principal.roles.includes("InstanceAdmin"),
        auth_time:
          principal.authTime === undefined
            ? null
            : new Date(principal.authTime * 1000),
      },
      await options.identityProvider.directory
        ?.groups(principal.objectId)
        .catch(() => null),
      attempt.step_up_intent ?? undefined,
      options.readWriterEvidence,
    );
    if (!result.rotated)
      return "recovery" in result && !stepUp ? reply.redirect("/") : fail(403);
    reply.setCookie(sessionCookie, token, {
      ...cookieOptions,
      maxAge: 8 * 60 * 60,
    });
    if (
      result.status === 204 &&
      attempt.step_up_intent &&
      "handover" in attempt.step_up_intent
    ) {
      const { environmentId, instanceId } = attempt.step_up_intent.handover;
      if (!options.recoveryResources || !options.recoveryArm)
        return finish("failed");
      try {
        await applyHandover(
          options.db,
          options.tenantId,
          environmentId,
          instanceId,
          options.recoveryResources,
          options.recoveryArm,
        );
      } catch {
        return finish("failed");
      }
    }
    if (stepUp)
      return finish(
        result.status === 204
          ? "done"
          : result.status === 428
            ? "claim"
            : "failed",
      );
    return reply.redirect("/");
  });

  app.post<{ Body: { state?: unknown } | null }>(
    "/auth/step-up/cancel",
    async (request, reply) => {
      if (!options || !sameOrigin(request)) return reply.code(403).send();
      const state = request.body?.state;
      if (typeof state !== "string" || !/^s\.[A-Za-z0-9_-]{43}$/.test(state))
        return reply.code(400).send();
      const browser = stepUpBrowser(request, state);
      if (!browser) return reply.code(409).send();
      const attempt = await takeLogin(options.db, browser, digest(state));
      return reply
        .clearCookie(stepUpCookie(state), cookieOptions)
        .code(attempt ? 204 : 409)
        .send();
    },
  );

  app.post("/auth/logout", async (request, reply) => {
    if (!options || !sameOrigin(request)) return reply.code(403).send();
    const hash = cookieHash(request, sessionCookie);
    const attempt = cookieHash(request, loginCookie);
    await endSession(options.db, hash, attempt);
    return reply
      .clearCookie(sessionCookie, cookieOptions)
      .clearCookie(loginCookie, cookieOptions)
      .code(204)
      .send();
  });

  app.patch("/api/preferences", async (request, reply) => {
    if (!sameOrigin(request)) return reply.code(403).send();
    if (!validPreferences(request.body)) {
      await session(request);
      return reply.code(400).send();
    }
    const active = await session(request, request.body);
    if (!active) return reply.code(401).send();
    if (!active.preferences) return reply.code(403).send();
    return active.preferences;
  });
}
