import { expect, test } from "@playwright/test";

test.use({
  baseURL: "http://127.0.0.1:" + (process.env.ONBOARDING_PORT ?? "18086"),
});
for (const language of ["en", "de"] as const) {
  test(
    "onboards a subnet, reviews and commits its Managed NSG, and picks the Zone in " +
      language,
    async ({ page }) => {
      const german = language === "de",
        subnet = german ? "green" : "blue",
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
      await page.getByRole("button", { name: subnet, exact: true }).click();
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

test("imports an attached NSG and confirms the translated traffic in Review", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Test Rule editor" }).click();
  await page.getByRole("link", { name: "Zones", exact: true }).click();
  await page.getByRole("button", { name: "Candidates", exact: true }).click();
  await page.getByRole("button", { name: "adopt", exact: true }).click();
  const form = page.getByRole("dialog");
  await expect(form.getByLabel("Preserve behaviour")).toBeChecked();
  await form.getByLabel("Preserve behaviour").uncheck();
  await expect(form).toContainText("explicit allow Rules");
  await form.getByLabel("Preserve behaviour").check();
  await expect(form.getByLabel("Managed NSG name")).toHaveValue("Legacy-adopt");
  await expect(
    form.getByRole("region", { name: "Import result" }),
  ).toContainText("Allow-Web");
  await form.getByLabel("Egress posture").selectOption("strict");
  await form.getByRole("button", { name: "Add Zone to Change set" }).click();
  await expect(form).toHaveCount(0);
  await page.getByRole("button", { name: "Review", exact: true }).click();
  const review = page.getByRole("dialog", { name: "Review" });
  await expect(review).toContainText(
    "The translated NSG allows the same traffic",
  );
  await expect(review).toContainText("Legacy-adopt");
  await review.getByRole("button").first().click();
  await page.getByRole("button", { name: "Commit", exact: true }).click();
  await page.getByLabel("Description").fill("Adopt existing NSG");
  await page.getByRole("button", { name: "Create Version" }).click();
  await expect(page).toHaveURL(/#\/versions$/);
});

test("resolves a blocking shared-NSG Import in German Review", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Test Rule editor" }).click();
  await page.getByRole("button", { name: "Deutsch", exact: true }).click();
  await page.getByRole("link", { name: "Zones", exact: true }).click();
  await page.getByRole("button", { name: "Kandidaten", exact: true }).click();
  await page.getByRole("button", { name: "swap", exact: true }).click();
  const form = page.getByRole("dialog");
  await form.getByLabel("Verhalten erhalten").uncheck();
  await expect(
    form.getByRole("region", { name: "Import-Ergebnis" }),
  ).toContainText("Legacy Rule ausgelassen");
  await form
    .getByRole("button", { name: "Zone zum Change set hinzufügen" })
    .click();
  await expect(form).toHaveCount(0);
  await page.getByRole("button", { name: "Review", exact: true }).click();
  const review = page.getByRole("dialog", { name: "Review" });
  await expect(review).toContainText("Blockierende Import-Hinweise");
  await expect(review).toContainText("Traffic-Änderungen");
  await review
    .getByRole("button", { name: "Auslassen dieser Legacy Rule bestätigen" })
    .click();
  await expect(review).toContainText("Legacy-Source-Port");
  await expect(review.locator("time")).toBeVisible();
  await review.getByRole("button").first().click();
  await page.getByRole("button", { name: "Commit", exact: true }).click();
  await page.getByLabel("Beschreibung").fill("Legacy NSG austauschen");
  await page.getByRole("button", { name: "Version erstellen" }).click();
  await expect(page).toHaveURL(/#\/versions$/);
});
