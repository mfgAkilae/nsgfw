import { expect } from "@playwright/test";
import { test } from "./isolated-settings.ts";

test.use({ recoveryDeployment: true });

test("counts the scoped Inbox alerts, opens a failed Deployment and a held expiry, and queues a test from Alert channel settings", async ({
  page,
}) => {
  await page.goto("/auth/login");
  await page.getByRole("link", { name: "Test Rule editor" }).click();
  expect((await page.request.post("/fixture/held-expiry")).ok()).toBe(true);
  const response = await page.request.get("/api/me/inbox");
  expect(response.ok()).toBe(true);
  const rows = (await response.json()) as { kind: string }[];
  expect(rows.some((row) => row.kind === "deploymentFailed")).toBe(true);
  expect(rows.some((row) => row.kind === "expiryNotice")).toBe(true);
  const bell = page.getByRole("link", {
    name: `Inbox (${String(rows.length)} waiting)`,
    exact: true,
  });
  await bell.click();
  await expect(page.locator(".inbox-list li")).toHaveCount(rows.length);
  const held = page
    .locator(".inbox-list li")
    .filter({ hasText: "Rule expiry held" });
  await expect(held).toContainText("expiring-allow · 2099-06-30");
  await expect(held).toContainText("Disabling the Rule closes a Tool path.");
  await held.getByRole("link", { name: "Show Rules" }).click();
  await expect(page).toHaveURL(/#\/rules\?q=expiring-allow$/);
  await expect(
    page.getByRole("searchbox", { name: "Search Rules" }),
  ).toHaveValue("expiring-allow");
  await expect(page.getByText(/^1 of \d+ Rules$/)).toBeVisible();
  await expect(page.locator(".rule-grid")).toContainText("Expiring allow");
  await page.goBack();
  await expect(page.locator(".inbox-list li")).toHaveCount(rows.length);
  await page
    .getByRole("link", { name: /Failed Deployment/ })
    .first()
    .click();
  await expect(page).toHaveURL(/#\/deployments\/[^/]+\/1$/);
  await page.getByRole("link", { name: "Admin", exact: true }).click();
  await page.getByRole("link", { name: "Alert channel", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Send test alert" }),
  ).toBeDisabled();
  await page.getByLabel("Channel type").selectOption("webhook");
  await page.getByLabel("Key Vault secret name").fill("fixture-alerts");
  await page.getByRole("button", { name: "Save settings" }).click();
  await page.getByRole("button", { name: "Send test alert" }).click();
  await expect(
    page.getByRole("listitem").filter({ hasText: "Queued" }),
  ).toContainText("Test alert");
});
