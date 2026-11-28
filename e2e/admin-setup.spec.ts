import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
const baseURL = "http://127.0.0.1:" + (process.env.ADMIN_SETUP_PORT ?? "18088");
test.use({ baseURL, viewport: { width: 390, height: 844 } });
async function saveSettings(page: Page, expected: object) {
  const saved = page.waitForResponse(
    (r) => r.request().method() === "PATCH" && r.url().endsWith("/settings"),
  );
  await page.getByRole("button", { name: "Save settings" }).click();
  const response = await saved;
  expect(response.status()).toBe(204);
  expect(response.request().postDataJSON()).toEqual(expected);
  await expect(page.getByRole("status")).toContainText("Settings saved");
  return response.url();
}

async function concurrentChange(page: Page, url: string, data: object) {
  const response = await page.request.patch(url, {
    headers: { origin: baseURL },
    data,
  });
  expect(response.status()).toBe(204);
  await page.evaluate(() =>
    window.dispatchEvent(new Event("visibilitychange")),
  );
}

test("completes Setup steps through the normal settings pages and retains them after signing in again", async ({
  page,
  context,
  browser,
}) => {
  const external: string[] = [];
  await context.route(
    (u) => u.hostname !== "127.0.0.1",
    async (route) => {
      external.push(route.request().url());
      await route.abort();
    },
  );
  await page.goto("/auth/login");
  await page.getByRole("link", { name: "Environment administrator" }).click();
  await page.getByRole("link", { name: "Admin", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Setup", exact: true }),
  ).toBeVisible();
  const item = (name: string) =>
    page
      .getByRole("listitem")
      .filter({ has: page.getByRole("link", { name, exact: true }) });
  await expect(item("Onboard the first Environment")).toContainText(
    "Still needed",
  );
  await page
    .getByRole("link", { name: "Onboard the first Environment" })
    .click();
  await page.getByRole("button", { name: "Add Environment" }).click();
  await page.getByLabel("Environment name").fill("Setup networks");
  await page.getByLabel("Subscription IDs").fill(randomUUID());
  await page.getByRole("button", { name: "Check Azure access" }).click();
  await page.getByRole("button", { name: "Save Environment" }).click();
  await page.locator("summary").filter({ hasText: "Setup networks" }).click();
  await page.getByLabel("Drift poll interval (minutes)").fill("9");
  await page.getByLabel("Hits window (days)").fill("12");
  await page.getByLabel("flushConnection", { exact: true }).check();
  await page.getByLabel(/Automatically overwrite/).check();
  const environmentUrl = await saveSettings(page, {
    driftPollMinutes: 9,
    hitsWindowDays: 12,
    flushConnection: true,
    automaticOverwrite: true,
  });
  await page.getByLabel(/Automatically overwrite/).uncheck();
  await concurrentChange(page, environmentUrl, { hitsWindowDays: 19 });
  await expect(page.getByLabel("Hits window (days)")).toHaveValue("19");
  await saveSettings(page, { automaticOverwrite: false });
  await page.reload();
  await page.locator("summary").filter({ hasText: "Setup networks" }).click();
  await expect(page.getByLabel("Hits window (days)")).toHaveValue("19");
  await expect(
    page.getByLabel("flushConnection", { exact: true }),
  ).toBeChecked();
  await page.getByRole("link", { name: "Setup", exact: true }).click();
  await expect(item("Onboard the first Environment")).toContainText("Done");
  await expect(
    item("Verify Azure Reader and Writer permissions"),
  ).toContainText("Done");
  await expect(item("Onboard the first Zones")).toContainText("Still needed");
  await page.getByRole("link", { name: "Configure an alert channel" }).click();
  await page.getByLabel("Channel type").selectOption("webhook");
  await page.getByLabel("Key Vault secret name").fill("setup-alerts");
  await page.getByRole("button", { name: "Save settings" }).click();
  await expect(page.getByRole("status")).toContainText("Settings saved");
  await page.getByRole("link", { name: "Instance", exact: true }).click();
  expect(
    await page
      .locator(".admin-settings")
      .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
  ).toBe(true);
  await page.getByRole("link", { name: "Manage Tool paths" }).click();
  await expect(
    page.getByRole("heading", { name: "Admin additions" }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "From deployment (read-only)" }),
  ).toBeVisible();
  await page.getByRole("link", { name: "Instance", exact: true }).click();
  const threshold = page.locator('input[name="fanOutThreshold"]');
  await threshold.fill("117");
  await page.getByLabel("Settle time (seconds)", { exact: true }).fill("17");
  const instanceUrl = await saveSettings(page, {
    fanOutThreshold: 117,
    settleSeconds: 17,
  });
  await page.getByLabel("Access contact").fill("Setup network desk");
  await concurrentChange(page, instanceUrl, { fanOutThreshold: 124 });
  await expect(threshold).toHaveValue("124");
  await saveSettings(page, { accessContact: "Setup network desk" });
  await expect(threshold).toHaveValue("124");
  await page.locator('textarea[name="managementPorts"]').fill("");
  await saveSettings(page, { managementPorts: [] });
  await page.getByRole("button", { name: "Save Approval level" }).click();
  await expect(page.getByText("Approval level saved.")).toBeVisible();
  await page.getByRole("link", { name: "Setup", exact: true }).click();
  await expect(item("Choose the Instance Approval level")).toContainText(
    "Done",
  );
  await expect(item("Configure an alert channel")).toContainText("Done");
  await page.getByRole("link", { name: "Configure an alert channel" }).click();
  await page.getByLabel("Channel type").selectOption("none");
  await saveSettings(page, { alertChannel: null });
  await page.getByRole("link", { name: "Setup", exact: true }).click();
  await expect(item("Configure an alert channel")).toContainText(
    "Still needed",
  );
  await page.getByRole("button", { name: "Hide Setup" }).click();
  await expect(page).toHaveURL(/#\/admin\/instance$/);
  await page.reload();
  await expect(page.getByRole("button", { name: "Show Setup" })).toBeVisible();
  await page.getByRole("button", { name: "Deutsch" }).click();
  await page.getByRole("button", { name: "Einrichtung anzeigen" }).click();
  await expect(
    page.getByRole("heading", { name: "Einrichtung", exact: true }),
  ).toBeVisible();
  const guest = await browser.newContext({ baseURL });
  try {
    const p = await guest.newPage();
    await p.goto("/auth/login");
    await p.getByRole("link", { name: "Test guest" }).click();
    await expect(
      p.getByText("Setup network desk", { exact: true }),
    ).toBeVisible();
    await expect(
      p.getByRole("link", { name: "Admin", exact: true }),
    ).toHaveCount(0);
  } finally {
    await guest.close();
  }
  expect(external).toEqual([]);
});
