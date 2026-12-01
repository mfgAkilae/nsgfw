import { toolPathsSchema } from "@nsgfw/model";
import { defaultDatabasePoolSize, type DatabaseOptions } from "@nsgfw/db";
import { parseArgs } from "node:util";

export class StartupError extends Error {}

/** Upper bound for NSGFW_PREVIEW_WORKERS. Each slot retains its own copy of
 * the published Rule base, translation and deployed state. */
export const maxPreviewWorkers = 16;
/** Rule writes an API process admits at once without NSGFW_RULE_WRITE_LIMIT. */
export const defaultRuleWriteLimit = 4;
/** Each admitted Rule write holds a pooled connection for its transaction.
 * Sessions, Preview polls and claims and health checks need the rest. */
export const ruleWritePoolReserve = 4;
export const maxPreviewDebounceMs = 2000;
/** Preview debounce without NSGFW_PREVIEW_DEBOUNCE_MS, chosen in issue 212. */
export const defaultPreviewDebounceMs = 150;

function readInteger(
  value: string | undefined,
  name: string,
  min: number,
  max: number,
) {
  if (value === undefined) return;
  const count = Number(value);
  if (!/^\d+$/.test(value) || count < min || count > max)
    throw new StartupError(
      `${name} must be an integer from ${String(min)} through ${String(max)}.`,
    );
  return count;
}

function readDatabaseOptions(env: NodeJS.ProcessEnv): DatabaseOptions {
  const poolSize = readInteger(
    env.NSGFW_DATABASE_POOL_SIZE,
    "NSGFW_DATABASE_POOL_SIZE",
    ruleWritePoolReserve + 1,
    100,
  );
  const previewDebounceMs =
    readInteger(
      env.NSGFW_PREVIEW_DEBOUNCE_MS,
      "NSGFW_PREVIEW_DEBOUNCE_MS",
      0,
      maxPreviewDebounceMs,
    ) ?? defaultPreviewDebounceMs;
  return {
    ...(poolSize !== undefined && { poolSize }),
    previewDebounceMs,
  };
}

function readPort(
  value: string | undefined,
  fallback: number,
  name: string,
): number {
  if (value === undefined) return fallback;
  const port = Number(value);
  if (
    !/^\d+$/.test(value) ||
    !Number.isSafeInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    throw new StartupError(`${name} must be a port between 1 and 65535.`);
  }
  return port;
}

export function readConfig(args: string[], env: NodeJS.ProcessEnv) {
  let role: string | undefined;
  try {
    role = parseArgs({
      args,
      options: { role: { type: "string", default: "all" } },
    }).values.role;
  } catch {
    throw new StartupError("Usage: nsgfw [--role all|api|worker|migrate]");
  }
  if (
    role !== "all" &&
    role !== "api" &&
    role !== "worker" &&
    role !== "migrate"
  ) {
    throw new StartupError(
      "Unknown role. Expected all, api, worker or migrate.",
    );
  }
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new StartupError("DATABASE_URL is required.");
  if (role === "migrate") return { role, databaseUrl } as const;

  const healthPort = readPort(env.HEALTH_PORT, 8081, "HEALTH_PORT");
  const database = readDatabaseOptions(env);
  if (role === "worker")
    return { role, databaseUrl, healthPort, database } as const;
  const appPort = readPort(env.APP_PORT, 8080, "APP_PORT");
  if (appPort === healthPort)
    throw new StartupError("APP_PORT and HEALTH_PORT must differ.");
  // Unset derives the slot count from the container's CPU limit at startup.
  const previewWorkers = readInteger(
    env.NSGFW_PREVIEW_WORKERS,
    "NSGFW_PREVIEW_WORKERS",
    1,
    maxPreviewWorkers,
  );
  const ruleWriteLimit = readInteger(
    env.NSGFW_RULE_WRITE_LIMIT,
    "NSGFW_RULE_WRITE_LIMIT",
    1,
    32,
  );
  const poolSize = database.poolSize ?? defaultDatabasePoolSize;
  if (
    (ruleWriteLimit ?? defaultRuleWriteLimit) >
    poolSize - ruleWritePoolReserve
  )
    throw new StartupError(
      `NSGFW_RULE_WRITE_LIMIT must leave ${String(ruleWritePoolReserve)} of the ${String(poolSize)} database connections (NSGFW_DATABASE_POOL_SIZE) free.`,
    );
  return {
    role,
    databaseUrl,
    healthPort,
    appPort,
    previewWorkers,
    ruleWriteLimit,
    database,
  } as const;
}

export function readToolPathsConfig(input: string | undefined) {
  if (!input) return;
  try {
    return toolPathsSchema.parse(JSON.parse(input));
  } catch {
    throw new StartupError(
      "NSGFW_TOOL_PATHS must contain a nonempty JSON array of Tool path flows.",
    );
  }
}
