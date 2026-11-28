import { expect, test } from "@playwright/test";

test.use({
  baseURL: "http://127.0.0.1:" + (process.env.ONBOARDING_PORT ?? "18086"),
});
for (const [language, subnet] of [
  ["en", "blue"],
  ["de", "green"],
  ["en", "dual"],
] as const) {
  test(
    "onboards a subnet, reviews and commits its Managed NSG, and picks the Zone in " +
      language +
      " (" +
      subnet +
      ")",
    async ({ page }) => {
      const german = language === "de",
        name = "Workload " + subnet;
      await page.goto("/");
      await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
      await page.getByRole("link", { name: "Test Rule editor" }).click();
      await page.getByRole("link", { name: "Zones", exact: true }).click();
      if (german)
        await page
          .getByRole("button", { name: "Deutsch", exact: true })
          .click();
      await page
        .getByRole("button", {
          name: german ? "Kandidaten" : "Candidates",
          exact: true,
        })
        .click();
      const candidate = page.getByRole("row").filter({
        has: page.getByRole("button", { name: subnet, exact: true }),
      });
      if (subnet === "dual")
        await expect(candidate).toContainText("10.26.4.0/24, fd00:26:0:4::/64");
      await candidate
        .getByRole("button", { name: subnet, exact: true })
        .click();
      const form = page.getByRole("dialog");
      await expect(form.getByRole("checkbox")).toBeChecked();
      await expect(form).toContainText("UDP/TCP 53 → 10.26.0.4, 10.26.0.5");
      await expect(form).toContainText(
        german ? "explizite Allow Rules" : "explicit allow Rules",
      );
      await form
        .getByLabel(german ? "Zone-Name" : "Zone name", { exact: true })
        .fill(name);
      await expect(
        form.getByLabel(german ? "Name der Managed NSG" : "Managed NSG name"),
      ).toHaveValue("nsg-" + subnet);
      await form
        .getByRole("button", {
          name: german
            ? "Zone zum Change set hinzufügen"
            : "Add Zone to Change set",
        })
        .click();
      await expect(form).toHaveCount(0);
      await page.getByRole("button", { name: "Review", exact: true }).click();
      const review = page.getByRole("dialog");
      const nsg = review
        .locator("summary")
        .filter({ hasText: "/networkSecurityGroups/nsg-" + subnet });
      await nsg.click();
      for (const sys of [
        "nsgfw-platform-lb",
        "nsgfw-denyall-in",
        "nsgfw-denyall-out",
        ...(subnet === "dual"
          ? [
              "nsgfw-platform-lb-v6",
              "nsgfw-intrazone-in-v4",
              "nsgfw-intrazone-in-v6",
            ]
          : []),
      ])
        await expect(review).toContainText(sys);
      await expect(review).toContainText(name + " DNS");
      await expect(review).toContainText("/subnets/" + subnet);
      await review.getByRole("button").first().click();
      await page.getByRole("button", { name: "Commit", exact: true }).click();
      const commit = page.getByRole("dialog");
      await commit
        .getByLabel(german ? "Beschreibung" : "Description")
        .fill(name);
      await commit
        .getByRole("button", {
          name: german ? "Version erstellen" : "Create Version",
        })
        .click();
      await expect(page).toHaveURL(/#\/versions$/);
      await page.goto("/#/rules");
      await page
        .getByRole("button", {
          name: german ? "Neue Rule" : "New Rule",
          exact: true,
        })
        .click();
      for (const side of ["Source", "Destination"]) {
        const picker = page
          .getByRole("dialog")
          .getByLabel(side, { exact: true });
        await picker.selectOption({ label: name });
        await expect(picker.locator("option:checked")).toHaveText(name);
      }
      await page.goto("/#/versions");
      const version = page
        .getByRole("row")
        .filter({ has: page.getByRole("cell", { name, exact: true }) });
      await version.getByRole("button", { name: /Revert.*Commit/ }).click();
      const setup = page.getByRole("dialog");
      const remove = setup.getByRole("checkbox", { name: new RegExp(name) });
      await expect(remove).not.toBeChecked();
      await expect(setup).toContainText(/deny-all/i);
      await remove.check();
      await setup
        .getByRole("button", {
          name: german ? "Change set erstellen" : "Create Change set",
        })
        .click();
      const rollback = page.getByRole("dialog", { name: "Review" });
      await expect(rollback).toContainText(name + " DNS");
      await expect(rollback).toContainText(/Revert.*Commit/);
    },
  );
}
