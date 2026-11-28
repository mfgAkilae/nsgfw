import { hasRequiredSchema, migrate, openDatabase } from "@nsgfw/db";
import type { FastifyInstance } from "fastify";
import { readConfig, StartupError } from "./config.js";

async function main(): Promise<void> {
  const config = readConfig(process.argv.slice(2), process.env);
  const db = openDatabase(
    config.databaseUrl,
    config.role === "migrate" ? "migrate" : "runtime",
  );
  if (config.role === "migrate") {
    try {
      await migrate(db);
    } finally {
      await db.destroy();
    }
    return;
  }

  const servers: FastifyInstance[] = [];
  let stopping = false;
  async function close() {
    if (stopping) return;
    stopping = true;
    const deadline = setTimeout(() => process.exit(1), 10_000).unref();
    try {
      const results = await Promise.allSettled(
        servers.map((server) => server.close()),
      );
      await db.destroy();
      if (results.some((result) => result.status === "rejected"))
        process.exitCode = 1;
    } finally {
      clearTimeout(deadline);
    }
  }

  try {
    if (!(await hasRequiredSchema(db))) {
      throw new StartupError(
        "Database schema is older than required. Run the migrate role first.",
      );
    }
    const { buildAppServer, buildHealthServer } = await import("./http.js");
    const health = buildHealthServer(() => hasRequiredSchema(db));
    servers.push(health);
    if (config.role !== "worker") {
      const { readEntraConfig } = await import("./entra-config.js");
      const entra = readEntraConfig(process.env);
      const sessions = entra && {
        db,
        origin: entra.origin,
        tenantId: entra.tenantId,
        accessContact: entra.accessContact,
        identityProvider: (await import("./identity.js")).entraIdentityProvider(
          entra,
        ),
      };
      const app = await buildAppServer(undefined, sessions);
      servers.push(app);
      await app.listen({ port: config.appPort, host: "0.0.0.0" });
    }
    await health.listen({ port: config.healthPort, host: "0.0.0.0" });
  } catch (error) {
    await close();
    throw error;
  }
  function shutdown() {
    void close().catch(() => {
      console.error("Runtime shutdown failed.");
      process.exitCode = 1;
    });
  }
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}

main().catch((error: unknown) => {
  console.error(
    error instanceof StartupError
      ? error.message
      : "Runtime failed. Check the database connection, permissions and listener configuration.",
  );
  process.exitCode = 1;
});
