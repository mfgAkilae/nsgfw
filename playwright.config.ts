import { defineConfig } from "@playwright/test";

const appPort = "18080";
const healthPort = "18081";
const folderCommitPort = process.env.FOLDER_COMMIT_PORT ?? "18118";
const terraformCommitPort = process.env.TERRAFORM_COMMIT_PORT ?? "18140";

export default defineConfig({
  testDir: "./e2e",
  forbidOnly: Boolean(process.env.CI),
  use: {
    baseURL: `http://127.0.0.1:${appPort}`,
    browserName: "chromium",
  },
  webServer: [
    {
      command: "node e2e/identity-server.ts --scheduled-commits",
      url:
        "http://127.0.0.1:" +
        (process.env.SCHEDULE_FIXTURE_PORT ?? "18126") +
        "/api/session",
      reuseExistingServer: false,
      stderr: "pipe",
    },
    {
      command: "node e2e/identity-server.ts --emergency",
      url:
        "http://127.0.0.1:" +
        (process.env.EMERGENCY_PORT ?? "18120") +
        "/api/session",
      reuseExistingServer: false,
      stderr: "pipe",
    },
    {
      command: "node e2e/identity-server.ts --health",
      url:
        "http://127.0.0.1:" +
        (process.env.HEALTH_FIXTURE_PORT ?? "18116") +
        "/api/session",
      reuseExistingServer: false,
      timeout: 60000,
    },
    {
      command: "node e2e/identity-server.ts --policy",
      url:
        "http://127.0.0.1:" +
        (process.env.POLICY_FIXTURE_PORT ?? "18106") +
        "/api/session",
      reuseExistingServer: false,
      stderr: "pipe",
    },
    {
      command: "node e2e/identity-server.ts --admin-setup",
      url:
        "http://127.0.0.1:" +
        (process.env.ADMIN_SETUP_PORT ?? "18088") +
        "/api/session",
      reuseExistingServer: false,
      timeout: 60000,
    },
    {
      command: "node e2e/identity-server.ts --coverage",
      url:
        "http://127.0.0.1:" +
        (process.env.COVERAGE_PORT ?? "18090") +
        "/api/session",
      reuseExistingServer: false,
      timeout: 60000,
    },
    {
      command: "node e2e/identity-server.ts --deployments",
      url:
        "http://127.0.0.1:" +
        (process.env.DEPLOYMENT_FIXTURE_PORT ?? "18092") +
        "/api/session",
      reuseExistingServer: false,
      stderr: "pipe",
    },
    {
      command: "node e2e/identity-server.ts --onboarding",
      url:
        "http://127.0.0.1:" +
        (process.env.ONBOARDING_PORT ?? "18086") +
        "/api/session",
      reuseExistingServer: false,
      stderr: "pipe",
    },
    {
      command:
        "node apps/server/dist/index.js --role migrate && node apps/server/dist/index.js --role api",
      env: { APP_PORT: appPort, HEALTH_PORT: healthPort },
      url: `http://127.0.0.1:${healthPort}/readyz`,
      reuseExistingServer: false,
      stderr: "pipe",
    },
    {
      command: "node e2e/identity-server.ts",
      url:
        "http://127.0.0.1:" +
        (process.env.IDENTITY_FIXTURE_PORT ?? "18082") +
        "/api/session",
      reuseExistingServer: false,
      stderr: "pipe",
    },
    {
      command: "node e2e/identity-server.ts --layer-warnings",
      url:
        "http://127.0.0.1:" +
        (process.env.LAYER_WARNINGS_PORT ?? "18104") +
        "/api/session",
      reuseExistingServer: false,
      stderr: "pipe",
    },
    {
      command: "node e2e/identity-server.ts --versions",
      url:
        "http://127.0.0.1:" +
        (process.env.VERSIONS_PORT ?? "18084") +
        "/api/session",
      reuseExistingServer: false,
      stderr: "pipe",
    },
    {
      // Folder commits need their own Version history and Approval settings.
      command: "node e2e/identity-server.ts --versions",
      env: { VERSIONS_PORT: folderCommitPort },
      url: `http://127.0.0.1:${folderCommitPort}/api/session`,
      reuseExistingServer: false,
      stderr: "pipe",
    },
    {
      // The Terraform Commit dialog needs its own Change set and Approval settings.
      command: "node e2e/identity-server.ts --versions",
      env: { VERSIONS_PORT: terraformCommitPort },
      url: `http://127.0.0.1:${terraformCommitPort}/api/session`,
      reuseExistingServer: false,
      stderr: "pipe",
    },
  ],
});
