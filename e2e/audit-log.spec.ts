import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { withFixtureSchemaLock } from "./fixture-schema.ts";
import {
  migrateJobQueue,
  openDatabase,
  startInstanceWorker,
  verifyAuditIfDue,
} from "../packages/db/dist/index.js";
test.use({
  baseURL: "http://127.0.0.1:" + (process.env.IDENTITY_FIXTURE_PORT ?? "18082"),
});
const jobs = "browser_audit_" + randomUUID().replaceAll("-", "");
let db: ReturnType<typeof openDatabase>,
  stop: (() => Promise<void>) | undefined;
test.beforeAll(async () => {
  const url = process.env.DATABASE_URL;
  if (!url)
    throw new Error("DATABASE_URL is required for the audit browser test.");
  db = openDatabase(url, "migrate");
  await migrateJobQueue(url, jobs);
  stop = await startInstanceWorker(
    url,
    {
      permissions: () => Promise.resolve(),
      auditVerification: () => verifyAuditIfDue(db),
    },
    jobs,
  );
});
test.afterAll(async () => {
  await stop?.();
  await withFixtureSchemaLock(db, "drop", (transaction) =>
    transaction.schema.dropSchema(jobs).ifExists().cascade().execute(),
  );
  await db.destroy();
});
test("opens the signed-in administrator's Audit log, verifies the chain and inspects an edit", async ({
  page,
}) => {
  test.setTimeout(150000);
  const subject = "Audit browser fixture " + randomUUID();
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Test Rule editor" }).click();
  await page.getByRole("button", { name: "New Rule" }).click();
  const panel = page.getByRole("dialog");
  await panel.getByLabel("Name", { exact: true }).fill(subject);
  await panel
    .getByLabel("Source", { exact: true })
    .selectOption("fixture-zone");
  await panel
    .getByLabel("Destination", { exact: true })
    .selectOption("builtin:any-address");
  await panel.getByRole("button", { name: "Add Rule" }).click();
  await expect(panel).toBeHidden();
  await page.getByRole("link", { name: "Admin", exact: true }).click();
  await page.getByRole("link", { name: "Audit log" }).click();
  const chain = page.getByRole("region", { name: "Audit chain" });
  const requested = page.waitForResponse((response) =>
    response.url().endsWith("/api/audit-log/verify"),
  );
  await chain.getByRole("button", { name: "Verify now" }).click();
  expect((await requested).status()).toBe(202);
  await page.getByRole("link", { name: "Health", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Health" })).toBeVisible();
  await expect(chain.getByRole("status")).toContainText("Chain intact", {
    timeout: 100000,
  });
  await expect(chain.getByRole("button", { name: "Verify now" })).toBeEnabled({
    timeout: 100000,
  });
  await page.getByRole("link", { name: "Audit log" }).click();
  await page.getByLabel("Search person, subject, ticket or text").fill(subject);
  await page.getByRole("button", { name: "Apply filters" }).click();
  const action = page
    .getByRole("row")
    .filter({ hasText: subject })
    .getByRole("button", { name: "Create Rule" });
  await action.click();
  const detail = page.getByRole("dialog", { name: "Entry details" });
  await expect(detail).toContainText("zone:fixture-zone");
  await expect(
    detail.locator("dd").filter({ hasText: /^[a-f0-9]{64}$/ }),
  ).toHaveCount(2);
  await detail.getByText("JSON entry").click();
  await expect(detail.locator("pre")).toContainText('"previousHash"');
  await detail.getByRole("button", { name: "Close details" }).click();
  await page.getByLabel("Scope", { exact: true }).fill("zone:unknown");
  await page.getByRole("button", { name: "Apply filters" }).click();
  await expect(page.getByText("No matching audit entries.")).toBeVisible();
  await page.getByRole("button", { name: "Deutsch" }).click();
  await expect(page.getByRole("heading", { name: "Audit Log" })).toBeVisible();
  const reset = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === "/api/audit-log" && !url.search;
  });
  await page.getByRole("button", { name: "Filter zurücksetzen" }).click();
  expect((await reset).status()).toBe(200);
  const search = page.getByLabel("Person, Subject, Ticket oder Text suchen");
  await expect(search).toHaveValue("");
  await expect(page.getByLabel("Scope", { exact: true })).toHaveValue("");
  // A busy Instance can fill the first Audit page while verification runs.
  await search.fill(subject);
  await page.getByRole("button", { name: "Filter anwenden" }).click();
  await expect(
    page
      .getByRole("row")
      .filter({ hasText: subject })
      .getByRole("button", { name: "Rule erstellen" }),
  ).toBeVisible();
  await page.context().clearCookies();
  await page.getByRole("button", { name: "Filter anwenden" }).click();
  await expect(
    page.getByRole("link", { name: "Sign in with Microsoft" }),
  ).toBeVisible();
  await expect(page.getByText(subject)).toHaveCount(0);
});
