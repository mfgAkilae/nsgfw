import { access } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import fastifyStatic from "@fastify/static";
import { registerOpenApi } from "./openapi.js";
import Fastify from "fastify";
import { StartupError } from "./config.js";
import { sessionRoutes, type SessionOptions } from "./session-routes.js";

export function buildHealthServer(isReady: () => Promise<boolean>) {
  const health = Fastify();
  health.get("/livez", (_request, reply) => reply.code(200).send());
  health.get("/readyz", async (_request, reply) => {
    const ready = await isReady().catch(() => false);
    return reply.code(ready ? 200 : 503).send();
  });
  return health;
}

function isReserved(path: string) {
  return (
    path === "/api" ||
    path.startsWith("/api/") ||
    path === "/auth" ||
    path.startsWith("/auth/") ||
    path === "/livez" ||
    path === "/readyz"
  );
}

export async function buildAppServer(
  webRoot = fileURLToPath(new URL("../../web/dist/", import.meta.url)),
  sessions?: SessionOptions,
) {
  try {
    await access(join(webRoot, "index.html"));
  } catch {
    throw new StartupError("The web build is missing its index.html.");
  }
  const app = Fastify();
  await registerOpenApi(app);
  await app.register((scope) => sessionRoutes(scope, sessions));
  await app.register(fastifyStatic, {
    root: webRoot,
    wildcard: false,
    globIgnore: ["api", "api/**", "auth", "auth/**", "livez", "readyz"],
  });
  app.setNotFoundHandler((request, reply) => {
    const path = request.url.split("?", 1)[0] ?? "/";
    if (
      (request.method === "GET" || request.method === "HEAD") &&
      request.headers.accept?.includes("text/html") &&
      !isReserved(path) &&
      !path.startsWith("/assets/") &&
      !extname(path)
    ) {
      return reply.sendFile("index.html");
    }
    return reply.code(404).send();
  });
  return app;
}
