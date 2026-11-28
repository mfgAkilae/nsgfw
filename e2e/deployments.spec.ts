import { expect, test } from "@playwright/test";

test.use({
  baseURL:
    "http://127.0.0.1:" + (process.env.DEPLOYMENT_FIXTURE_PORT ?? "18088"),
});
for (const language of ["en", "de"]) {
  test(
    "follows a Version into its Deployment and ordered writes in " + language,
    async ({ page }) => {
      const de = language === "de";
      await page.goto("/");
      await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
      await page.getByRole("link", { name: "Test Rule editor" }).click();
      if (de)
        await page
          .getByRole("button", { name: "Deutsch", exact: true })
          .click();
      const rail = page.getByRole("navigation", {
        name: de ? "Hauptnavigation" : "Primary navigation",
      });
      const deploymentEntry = rail.locator('a[href="#/deployments"]');
      await expect(deploymentEntry).toHaveCount(1);
      await expect(
        deploymentEntry.getByRole("img", {
          name: de
            ? "Ein Deployment ist fehlgeschlagen"
            : "A Deployment failed",
        }),
      ).toBeVisible();
      await deploymentEntry.click();
      const history = page.getByRole("table");
      await expect(history.getByRole("row")).toHaveCount(3);
      const idle = page.getByRole("button", { name: /Standby/ });
      await expect(idle).toContainText(
        de ? "Kein Deployment" : "No Deployment",
      );
      await idle.click();
      await expect(
        page.getByText(
          de
            ? "Keine Deployments in dieser Ansicht."
            : "No Deployments in this view.",
        ),
      ).toBeVisible();
      await page.getByRole("button", { name: /App networks/ }).click();
      await expect(history.getByRole("row")).toHaveCount(2);
      await expect(history).toContainText(
        de ? "1 von 2 bestätigt" : "1 of 2 confirmed",
      );
      const progress = history.getByRole("button", {
        name: de ? "1 von 2 bestätigt" : "1 of 2 confirmed",
      });
      await progress.click();
      await expect(history.locator("ol > li")).toHaveCount(2);
      await expect(history.locator("ol > li").last()).toContainText(
        "ARM HTTP 403",
      );
      await progress.click();
      await history.getByRole("link", { name: /V1.*App networks/ }).click();
      const plan = page
        .getByRole("heading", { name: de ? "Schreibplan" : "Write plan" })
        .locator("..");
      const writes = plan.locator("ol > li");
      await expect(writes).toHaveCount(2);
      await expect(writes.nth(0)).toContainText("app-nsg");
      await expect(writes.nth(0)).toContainText(de ? "Bestätigt" : "Confirmed");
      await expect(writes.nth(0)).toContainText(
        de ? "Wartezeit: 10 s" : "Settle time: 10 s",
      );
      await expect(writes.nth(1)).toContainText(
        de ? "Nach app-nsg" : "After app-nsg",
      );
      await expect(writes.nth(1)).toContainText("ARM HTTP 403");
      await page.reload();
      await expect(writes.nth(1)).toContainText(
        de ? "Fehlgeschlagen" : "Failed",
      );
      await rail.getByRole("link", { name: "Versions", exact: true }).click();
      const row = page
        .getByRole("row")
        .filter({ hasText: "Associate application subnet" });
      await expect(row).toContainText(
        de ? "Standby · Kein Deployment" : "Standby · No Deployment",
      );
      await expect(
        row.getByRole("link", {
          name: de ? "App networks · Ausstehend" : "App networks · Pending",
        }),
      ).toBeVisible();
      await row
        .getByRole("link", {
          name: de ? "West · Ausgerollt" : "West · Deployed",
        })
        .click();
      await expect(
        page.getByRole("heading", { name: "Version 1 · West" }),
      ).toBeVisible();
      await expect(writes).toHaveCount(1);
      await expect(writes.first()).toContainText("west-nsg");
    },
  );
}
