import { expect, test } from "@playwright/test";

const baseURL =
  "http://127.0.0.1:" + (process.env.HEALTH_FIXTURE_PORT ?? "18116");
test.use({ baseURL });

test("Instance viewer reads Health and grouped actions in English and German", async ({
  page,
}) => {
  await page.goto("/auth/login");
  await page.getByRole("link", { name: "Scoped viewer" }).click();
  await page.goto("/#/admin");
  await page.getByRole("link", { name: "Health", exact: true }).click();
  const strip = page.locator(".health-strip");
  await expect(strip).toContainText("Background jobs");
  await expect(strip).toContainText("Audit chain");
  await expect(strip).toContainText("Expires within 30 days");
  const action = "Microsoft.Network/networkSecurityGroups/write";
  const group = page
    .locator("section")
    .filter({
      has: page.getByRole("heading", {
        name: "Missing action: " + action,
        exact: true,
      }),
    })
    .last();
  await expect(group.getByRole("listitem")).toHaveCount(2);
  await expect(group).toContainText("App networks");
  await expect(page.getByRole("button", { name: "Verify now" })).toHaveCount(0);
  await page.getByRole("button", { name: "Deutsch" }).click();
  await expect(
    page.getByRole("heading", { name: "Zustand", exact: true }),
  ).toBeVisible();
  await expect(strip).toContainText("Hintergrundjobs");
  await expect(strip).toContainText("Läuft innerhalb von 30 Tagen ab");
  await expect(
    page.getByRole("heading", { name: "Fehlende Action: " + action }),
  ).toHaveCount(1);
});
