import { expect } from "@playwright/test";
import { test } from "./isolated-settings.js";

test("requires fresh InstanceAdmin sign-in for manual Recovery and shows the reason to a refused visitor", async ({
  page,
}) => {
  const reason = "Restore drill in Vienna";
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Access administrator" }).click();
  await page.goto("/#/admin/instance");
  const start = page.getByRole("button", { name: "Start Recovery mode" });
  await start.click();
  await page.getByRole("textbox", { name: "Reason for recovery" }).fill(reason);
  await start.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText(reason);
  const popup = page.context().waitForEvent("page");
  await dialog.getByRole("button", { name: "Sign in with Microsoft" }).click();
  await (
    await popup
  )
    .getByRole("link", { name: "Access administrator" })
    .click();
  await expect(
    page.getByRole("status").filter({ hasText: reason }),
  ).toBeVisible();
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Test guest" }).click();
  await expect(page.getByRole("status")).toContainText(reason);
  await expect(page.getByRole("status")).toContainText("access@example.test");
  expect(await page.getByRole("status").locator("time").innerText()).not.toBe(
    "",
  );
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Test administrator" }).click();
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: "Commits and Deployments are paused" }),
  ).toBeVisible();
  // The preceding API can still answer the expiry request during a rolling upgrade.
  await page.route("**/api/instance/rule-expiry", (route) =>
    route.fulfill({ json: { notices: [], prepared: [] } }),
  );
  const expiry = page.waitForResponse((r) =>
    r.url().endsWith("/api/instance/rule-expiry"),
  );
  await page.goto("/#/admin/health");
  await expiry;
  await expect(
    page.getByRole("heading", { name: "Recovery mode" }),
  ).toBeVisible();
});
