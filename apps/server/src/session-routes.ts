import { createHash, randomBytes } from "node:crypto";
import fastifyCookie from "@fastify/cookie";
import {
  accessSession,
  resolveBearer,
  auditTransaction,
  endSession,
  replaceSession,
  startLogin,
  takeLogin,
  type openDatabase,
  type Preferences,
} from "@nsgfw/db";
import type { FastifyError, FastifyInstance, FastifyRequest } from "fastify";
import type { IdentityProvider } from "./identity.js";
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

export interface SessionOptions {
  verifyBearer?: ReturnType<typeof entraBearerVerifier>;
  toolClientId?: string;
  toolSubnetIds?: readonly string[];
  azure?: EnvironmentAccess;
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
    if (browserOnly(req.routeOptions.url ?? "", req.method))
      return reply.code(403).send();
  });
  const principal: ResolvePrincipal = async (request) => {
    const bearer = bearerPrincipals.get(request);
    if (bearer) return bearer;
    const active = await session(request);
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
  accessRoutes(app, options, principal);
  ruleRoutes(app, options, principal);
  auditCollectionRoutes(app, options, principal);
  inventoryRoutes(app, options, principal);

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
    const active = await session(request);
    if (!options || !active)
      return { status: "signed-out", signInAvailable: Boolean(options) };
    const { displayName, preferences } = active;
    if (!preferences)
      return {
        status: "no-access",
        displayName,
        accessContact: options.accessContact,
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
