import { createHash, randomBytes } from "node:crypto";
import fastifyCookie from "@fastify/cookie";
import {
  instanceSettings,
  accessSession,
  readToolPaths,
  setToolPaths,
  expiryReport,
  claimExpiryProposal,
  expiryNoticesFor,
  expiryProposalsFor,
  endSession,
  replaceSession,
  startLogin,
  takeLogin,
  type openDatabase,
  type Preferences,
} from "@nsgfw/db";
import type { FastifyError, FastifyInstance, FastifyRequest } from "fastify";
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

export interface SessionOptions {
  paths?: readonly ToolPath[];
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
  app.setErrorHandler<FastifyError>((error, _request, reply) => {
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
    if (
      options &&
      who &&
      path?.startsWith("/api/") &&
      path !== "/api/environments/check" &&
      !["GET", "HEAD", "OPTIONS"].includes(request.method) &&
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
  async function session(request: FastifyRequest, preferences?: Preferences) {
    const hash = cookieHash(request, sessionCookie);
    if (!options || !hash) return undefined;
    const active = await accessSession(
      options.db,
      options.tenantId,
      hash,
      preferences,
      options.identityProvider.directory?.groups,
    );
    if (active?.objectId)
      auditActors.set(request, {
        id: active.objectId,
        name: active.displayName,
        admin: hasRole(active.grants, "admin", ["instance"]),
      });
    return active;
  }

  accessRoutes(app, options, session);
  app.get("/api/instance/tool-paths", async (request, reply) => {
    const active = await session(request);
    if (!options || !active) return reply.code(401).send();
    if (!active.sessionHash || !hasRole(active.grants, "admin", ["instance"]))
      return reply.code(403).send();
    return {
      deployment: options.paths ?? [],
      ownSubnetIds: options.toolSubnetIds ?? [],
      ...(await readToolPaths(options.db, options.tenantId)),
    };
  });
  app.put("/api/instance/tool-paths", async (request, reply) => {
    if (!sameOrigin(request)) return reply.code(403).send();
    const active = await session(request);
    if (!options || !active) return reply.code(401).send();
    if (!active.sessionHash || !hasRole(active.grants, "admin", ["instance"]))
      return reply.code(403).send();
    const parsed = adminToolPathsSchema.safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send({ reason: "invalidToolPaths" });
    const result = await setToolPaths(
      options.db,
      options.tenantId,
      {
        id: active.objectId,
        name: active.displayName,
        sessionHash: active.sessionHash,
      },
      parsed.data.revision,
      parsed.data.additions,
    );
    return reply.code(result.status).send(result.body);
  });

  app.get("/api/instance/rule-expiry", async (request, reply) => {
    const active = await session(request);
    if (!active || !options) return reply.code(401).send();
    if (!hasRole(active.grants, "admin", ["instance"]))
      return reply.code(403).send();
    return expiryReport(options.db, options.tenantId);
  });
  app.get("/api/me/rule-expiry/proposals", async (request, reply) => {
    const active = await session(request);
    if (!active || !options) return reply.code(401).send();
    reply.header("Cache-Control", "no-store");
    if (!active.objectId || !active.sessionHash) return [];
    return expiryProposalsFor(options.db, options.tenantId, {
      id: active.objectId,
      sessionHash: active.sessionHash,
    });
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
      if (!sameOrigin(request)) return reply.code(403).send();
      const active = await session(request);
      if (!active || !options) return reply.code(401).send();
      if (
        !active.objectId ||
        !active.sessionHash ||
        !hasRole(active.grants, "editor")
      )
        return reply.code(403).send();
      const status = await claimExpiryProposal(
        options.db,
        options.tenantId,
        {
          id: active.objectId,
          name: active.displayName,
          sessionHash: active.sessionHash,
        },
        request.params.id,
      );
      return reply
        .code(status)
        .send(status === 200 ? { setId: request.params.id } : undefined);
    },
  );
  app.get("/api/me/rule-expiry", async (request, reply) => {
    const active = await session(request);
    if (!active || !options) return reply.code(401).send();
    const hash = cookieHash(request, sessionCookie);
    if (!hash) return reply.code(401).send();
    return expiryNoticesFor(options.db, options.tenantId, hash);
  });

  ruleRoutes(app, options, session);
  auditCollectionRoutes(app, options, session);
  inventoryRoutes(app, options, session);

  environmentRoutes(
    app,
    options?.azure && { ...options, azure: options.azure },
    async (request) => {
      if (
        request.method !== "GET" &&
        request.method !== "HEAD" &&
        !sameOrigin(request)
      )
        return 403;
      const active = await session(request);
      if (!active) return 401;
      if (
        !active.objectId ||
        !active.sessionHash ||
        !hasRole(active.grants, "admin", ["instance"])
      )
        return 403;
      return {
        id: active.objectId,
        sessionHash: active.sessionHash,
        name: active.displayName,
      };
    },
  );

  app.get("/api/session", async (request) => {
    const active = await session(request);
    if (!options || !active)
      return { status: "signed-out", signInAvailable: Boolean(options) };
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
    return {
      status: "signed-in",
      displayName,
      role: active.instanceAdmin
        ? "InstanceAdmin"
        : accessRoles.findLast((role) => hasRole(active.grants, role)),
      ...(!active.instanceAdmin && { grants: active.grants }),
      preferences,
    };
  });

  app.get(
    "/auth/login",
    { exposeHeadRoute: false },
    async (_request, reply) => {
      if (!options || !redirectUri) return reply.code(503).send();
      const browser = random();
      const state = random();
      const nonce = random();
      const verifier = random();
      let location: string;
      try {
        location = await options.identityProvider.authorizationUrl({
          redirectUri,
          state,
          nonce,
          codeChallenge: digest(verifier),
        });
      } catch {
        return reply.code(503).send();
      }
      await startLogin(options.db, {
        browser_hash: digest(browser),
        state_hash: digest(state),
        nonce,
        code_verifier: verifier,
      });
      return reply
        .setCookie(loginCookie, browser, { ...cookieOptions, maxAge: 600 })
        .redirect(location);
    },
  );

  app.get<{
    Querystring: { code?: unknown; state?: unknown; error?: unknown };
  }>("/auth/callback", { exposeHeadRoute: false }, async (request, reply) => {
    if (!options || !redirectUri) return reply.code(503).send();
    const browser = cookieHash(request, loginCookie);
    const { state, code, error } = request.query;
    if (
      !browser ||
      typeof state !== "string" ||
      !/^[A-Za-z0-9_-]{43}$/.test(state)
    )
      return reply.code(400).send();
    const attempt = await takeLogin(options.db, browser, digest(state));
    if (!attempt) return reply.code(400).send();
    reply.clearCookie(loginCookie, cookieOptions);
    if (error !== undefined || typeof code !== "string" || !code)
      return reply.code(400).send();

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
      return reply.code(401).send();
    }
    if (principal.tenantId !== options.tenantId) return reply.code(401).send();
    const token = random();
    await replaceSession(
      options.db,
      cookieHash(request, sessionCookie),
      {
        session_hash: digest(token),
        tenant_id: principal.tenantId,
        object_id: principal.objectId,
        display_name: principal.displayName,
        instance_admin: principal.roles.includes("InstanceAdmin"),
      },
      await options.identityProvider.directory
        ?.groups(principal.objectId)
        .catch(() => null),
    );
    return reply
      .setCookie(sessionCookie, token, {
        ...cookieOptions,
        maxAge: 8 * 60 * 60,
      })
      .redirect("/");
  });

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
