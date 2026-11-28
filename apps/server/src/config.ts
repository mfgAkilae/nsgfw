import { toolPathsSchema } from "@nsgfw/model";
import { parseArgs } from "node:util";

export class StartupError extends Error {}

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
  if (role === "worker") return { role, databaseUrl, healthPort } as const;
  const appPort = readPort(env.APP_PORT, 8080, "APP_PORT");
  if (appPort === healthPort)
    throw new StartupError("APP_PORT and HEALTH_PORT must differ.");
  return { role, databaseUrl, healthPort, appPort } as const;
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
