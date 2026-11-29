import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test as browserTest, expect } from "@playwright/test";

// Each flow commits a global Version. Start its own migrated PostgreSQL schema
// and local identity server so that either language also runs independently.
export const test = browserTest.extend<{
  instanceSchema: string;
  flowHelpers: boolean;
  recoveryDeployment: boolean;
  recoveryOnboarding: boolean;
}>({
  flowHelpers: [false, { option: true }],
  recoveryOnboarding: [false, { option: true }],
  recoveryDeployment: [false, { option: true }],
  instanceSchema: "browser_settings_" + randomUUID().replaceAll("-", ""),
  baseURL: async (
    {
      playwright,
      instanceSchema,
      recoveryDeployment,
      recoveryOnboarding,
      flowHelpers,
    },
    use,
    info,
  ) => {
    const port =
      Number(process.env.SETTINGS_PORT ?? 18102) + 2 * info.parallelIndex;
    const baseURL = "http://127.0.0.1:" + String(port);
    if (flowHelpers && process.env.NSGFW_IMAGE_TEST) {
      await use(baseURL);
      return;
    }
    const server = spawn(
      process.execPath,
      [
        "e2e/identity-server.ts",
        recoveryDeployment
          ? "--deployments"
          : recoveryOnboarding
            ? "--onboarding"
            : "--settings",
        "--recovery-fixture",
        ...(flowHelpers ? ["--flow-helpers"] : []),
      ],
      {
        env: {
          ...process.env,
          ONBOARDING_PORT: String(port),
          SETTINGS_PORT: String(port),
          DEPLOYMENT_FIXTURE_PORT: String(port),
          NSGFW_FIXTURE_SCHEMA: instanceSchema,
        },
        stdio: ["ignore", "ignore", "inherit"],
      },
    );
    const stopped = once(server, "exit");
    const probe = await playwright.request.newContext({ baseURL });
    try {
      await expect
        .poll(async () => {
          if (server.exitCode !== null)
            throw new Error("Settings fixture exited");
          return (
            await probe.get("/api/session").catch(() => undefined)
          )?.status();
        })
        .toBe(200);
      await use(baseURL);
    } finally {
      await probe.dispose();
      server.kill("SIGTERM");
      await stopped;
    }
  },
});
