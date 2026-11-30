import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test as browserTest, expect } from "@playwright/test";
import {
  fixtureStartupMs,
  fixtureTimeoutMs,
  stopFixtureServer,
} from "./fixture-process.ts";

// Each flow commits a global Version. Start its own migrated PostgreSQL schema
// and local identity server so that either language also runs independently.
export const test = browserTest.extend<{
  instanceSchema: string;
  flowHelpers: boolean;
  recoveryDeployment: boolean;
  detachedNsg: boolean;
  recoveryOnboarding: boolean;
  retranslation: boolean;
  inbox: "proposals" | "review" | false;
}>({
  detachedNsg: [false, { option: true }],
  flowHelpers: [false, { option: true }],
  recoveryOnboarding: [false, { option: true }],
  recoveryDeployment: [false, { option: true }],
  retranslation: [false, { option: true }],
  inbox: [false, { option: true }],
  instanceSchema: async ({ retranslation, inbox }, use) => {
    const prefix = retranslation
      ? "browser_retranslation_"
      : inbox
        ? "browser_inbox_"
        : "browser_settings_";
    await use(prefix + randomUUID().replaceAll("-", ""));
  },
  baseURL: [
    async (
      {
        instanceSchema,
        recoveryDeployment,
        recoveryOnboarding,
        detachedNsg,
        flowHelpers,
        retranslation,
        inbox,
      },
      use,
      info,
    ) => {
      const port =
        Number(
          retranslation
            ? (process.env.RETRANSLATION_PORT ?? 18136)
            : inbox
              ? (process.env.INBOX_FIXTURE_PORT ?? 18108)
              : (process.env.SETTINGS_PORT ?? 22000),
        ) +
        2 * info.parallelIndex;
      const baseURL = "http://127.0.0.1:" + String(port);
      if ((flowHelpers || inbox) && process.env.NSGFW_IMAGE_TEST) {
        await use(baseURL);
        return;
      }
      const server = spawn(
        process.execPath,
        [
          "e2e/identity-server.ts",
          retranslation
            ? "--retranslation"
            : inbox
              ? "--inbox"
              : recoveryDeployment
                ? "--deployments"
                : recoveryOnboarding
                  ? "--onboarding"
                  : "--settings",
          ...(retranslation || inbox ? [] : ["--recovery-fixture"]),
          ...(inbox === "review" ? ["--inbox-review"] : []),
          ...(detachedNsg ? ["--detached-nsg"] : []),
          ...(flowHelpers ? ["--flow-helpers"] : []),
        ],
        {
          env: {
            ...process.env,
            ONBOARDING_PORT: String(port),
            SETTINGS_PORT: String(port),
            DEPLOYMENT_FIXTURE_PORT: String(port),
            RETRANSLATION_PORT: String(port),
            INBOX_FIXTURE_PORT: String(port),
            NSGFW_FIXTURE_SCHEMA: instanceSchema,
          },
          windowsHide: true,
          stdio: ["ignore", "ignore", "inherit", "ipc"],
        },
      );
      const stopped = new Promise<number | null>((resolve) => {
        server.once("close", resolve);
      });
      let ready = false;
      try {
        const message: unknown[] = await Promise.race([
          once(server, "message", {
            signal: AbortSignal.timeout(fixtureStartupMs),
          }),
          stopped.then((code) => {
            throw new Error(
              `Isolated fixture exited before startup (${String(code)})`,
            );
          }),
        ]);
        expect(message[0]).toBe(instanceSchema);
        ready = true;
        await use(baseURL);
      } finally {
        const code = await stopFixtureServer(server, stopped);
        if (ready) expect(code, "Identity fixture cleanup exit code").toBe(0);
      }
    },
    { scope: "test", timeout: fixtureTimeoutMs },
  ],
});
