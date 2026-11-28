import { expect, test } from "@playwright/test";

test("serves the console on the application port", async ({ page }) => {
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "nsgfw", exact: true }),
  ).toBeVisible();
});
