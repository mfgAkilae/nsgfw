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
  detachedNsg: boolean;
  recoveryOnboarding: boolean;
}>({
  detachedNsg: [false, { option: true }],
  flowHelpers: [false, { option: true }],
  recoveryOnboarding: [false, { option: true }],
  recoveryDeployment: [false, { option: true }],
  instanceSchema: "browser_settings_" + randomUUID().replaceAll("-", ""),
  baseURL: async (
    {
      instanceSchema,
      recoveryDeployment,
      recoveryOnboarding,
      detachedNsg,
      flowHelpers,
    },
    use,
    info,
  ) => {
    const port =
      Number(process.env.SETTINGS_PORT ?? 22000) + 2 * info.parallelIndex;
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
        ...(detachedNsg ? ["--detached-nsg"] : []),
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
        windowsHide: true,
        stdio: ["ignore", "ignore", "inherit", "ipc"],
      },
    );
    const stopped = once(server, "exit");
    try {
      const ready: unknown[] = await Promise.race([
        once(server, "message", { signal: AbortSignal.timeout(30000) }),
        stopped.then(([code]) => {
          throw new Error(
            `Settings fixture exited before startup (${String(code)})`,
          );
        }),
      ]);
      expect(ready[0]).toBe(instanceSchema);
      await use(baseURL);
    } finally {
      server.kill("SIGTERM");
      await stopped;
    }
  },
});
