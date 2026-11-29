import { test, expect } from "@playwright/test";
test.use({
  baseURL: "http://127.0.0.1:" + (process.env.EMERGENCY_PORT ?? "18120"),
});
for (const de of [false, true])
  test(
    "reviews an Emergency Commit and its local Policy finding in " +
      (de ? "German" : "English"),
    async ({ page, browser, baseURL }) => {
      await page.goto("/auth/login");
      await page.getByRole("link", { name: "Access administrator" }).click();
      if (de)
        await page
          .getByRole("button", { name: "Deutsch", exact: true })
          .click();
      await page.goto("/#/rules");
      await page
        .getByRole("button", { name: de ? "Neue Rule" : "New Rule" })
        .click();
      const editor = page.getByRole("dialog");
      await editor
        .getByLabel("Name", { exact: true })
        .fill(de ? "Emergency DE" : "Emergency EN");
      await editor
        .getByLabel("Source", { exact: true })
        .selectOption("fixture-zone");
      await editor
        .getByRole("button", { name: de ? "Rule hinzufügen" : "Add Rule" })
        .click();
      await page
        .getByRole("button", { name: "Emergency Commit", exact: true })
        .click();
      const dialog = page.getByRole("dialog", {
        name: "Emergency Commit",
        exact: true,
      });
      await expect(dialog).toContainText("Local NSG policy");
      const commit = dialog.getByRole("button", {
        name: "Emergency Commit",
        exact: true,
      });
      await expect(commit).toBeDisabled();
      await dialog
        .getByLabel(de ? "Beschreibung" : "Description", { exact: true })
        .fill(de ? "DE outage" : "EN outage");
      await dialog
        .getByLabel(
          de ? "Begründung für den Emergency Commit" : "Emergency reason",
        )
        .fill("Incident repair");
      await dialog
        .getByLabel(
          de ? "Waiver für dieses Finding erteilen" : "Waive this finding",
        )
        .check();
      await expect(
        dialog.getByLabel(de ? "Begründung für den Waiver" : "Waiver reason"),
      ).toHaveValue("Incident repair");
      await commit.click();
      const popup = page.waitForEvent("popup");
      await page
        .getByRole("button", {
          name: de ? "Mit Microsoft anmelden" : "Sign in with Microsoft",
          exact: true,
        })
        .click();
      await (
        await popup
      )
        .getByRole("link", { name: "Access administrator" })
        .click();
      await expect(page).toHaveURL(/#\/versions$/);
      await expect(
        page
          .getByRole("row")
          .filter({ hasText: de ? "DE outage" : "EN outage" }),
      ).toContainText("Emergency Commit");
      const other = await browser.newContext({ ...(baseURL && { baseURL }) });
      try {
        const reviewer = await other.newPage();
        await reviewer.goto("/auth/login");
        await reviewer.getByRole("link", { name: "Test Rule editor" }).click();
        if (de)
          await reviewer
            .getByRole("button", { name: "Deutsch", exact: true })
            .click();
        await reviewer.goto("/#/changes");
        const entry = reviewer
          .locator("article")
          .filter({ hasText: "Incident repair" });
        if (de) {
          await entry.getByRole("textbox").fill("Änderung zurücknehmen");
          await entry
            .getByRole("button", { name: "Ablehnen", exact: true })
            .click();
        } else
          await entry
            .getByRole("button", { name: "Approve afterwards", exact: true })
            .click();
        await expect(entry).toHaveCount(0);
        if (de) {
          await page.goto("/#/changes");
          await expect(
            page.locator("article").filter({ hasText: /Revert V\d+/ }),
          ).toBeVisible();
        }
      } finally {
        await other.close();
      }
    },
  );
