import { expect, test } from "@playwright/test";
import type { RuleWorkspace } from "../apps/web/src/rule-api.js";

test.use({ baseURL: "http://127.0.0.1:18082" });
for (const language of ["en", "de"] as const) {
  test(`create, validate, edit and discard a Rule in ${language}`, async ({
    page,
  }) => {
    const german = language === "de";
    if (german) await page.setViewportSize({ width: 390, height: 844 });
    // Hold the real workspace response until the mobile console has switched
    // languages. This covers the ordering that intermittently failed in #60.
    let release: (() => void) | undefined;
    const waitForSwitch = new Promise<void>((resolve) => {
      release = resolve;
    });
    if (german)
      await page.route(
        "**/api/rule-base",
        async (route) => {
          const response = await route.fetch();
          await waitForSwitch;
          await route.fulfill({ response });
        },
        { times: 1 },
      );
    await page.goto("/");
    await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
    await page.getByRole("link", { name: "Test Rule editor" }).click();
    if (german) {
      await expect(page.getByText("Loading Rules…")).toBeVisible();
      await page.getByRole("button", { name: "Deutsch" }).click();
      await expect(page.locator("html")).toHaveAttribute("lang", "de");
      release?.();
    }
    await expect(page.locator(".ag-overlay-no-rows-center")).toHaveText(
      german ? "Noch keine Rules." : "No Rules yet.",
    );
    await page
      .getByRole("button", { name: german ? "Neue Rule" : "New Rule" })
      .click();
    const dialog = page.getByRole("dialog");
    const submit = dialog.getByRole("button", {
      name: german ? "Rule hinzufügen" : "Add Rule",
    });
    const source = dialog.getByLabel("Source", { exact: true });
    await source.selectOption([]);
    await submit.click();
    await expect(source).toHaveAccessibleDescription(
      german ? "Wähle mindestens einen Eintrag." : "Select at least one entry.",
    );
    await source.selectOption("builtin:any-address");
    const name = dialog.getByLabel("Name", { exact: true });
    await expect(name).toHaveAccessibleDescription(
      german ? "Gib einen gültigen Wert ein." : "Enter a valid value.",
    );
    await name.fill("DNS policy");
    const expiry = dialog.getByLabel(german ? "Ablaufdatum" : "Expiry date");
    const badDate = german
      ? "Gib ein gültiges Datum ein."
      : "Enter a valid date.";
    await expiry.focus();
    await expiry.press("ArrowUp");
    await submit.click();
    await expect(expiry).toHaveAccessibleDescription(badDate);
    await expect(expiry).toBeFocused();
    await dialog.getByLabel("Action", { exact: true }).selectOption("allow");
    for (const label of ["Source", "Destination", "Service"])
      await expect(
        dialog.getByLabel(label, { exact: true }).locator("option:checked"),
      ).toHaveText("any");
    await dialog
      .getByLabel(german ? "Owner-Typ" : "Owner type")
      .selectOption("group");
    await dialog
      .getByLabel(german ? "Owner-Objekt-ID" : "Owner object ID")
      .fill("ops");
    await dialog
      .getByLabel(german ? "Ticket-Referenz" : "Ticket reference")
      .fill("INC-474");
    await expect(name).toHaveValue("DNS policy");
    await expect(
      dialog.getByLabel(german ? "Ticket-Referenz" : "Ticket reference"),
    ).toHaveValue("INC-474");
    await expiry.fill("2099-02-01");
    await submit.click();
    await expect(dialog).toHaveCount(0);
    const persisted = await page.request.get("/api/rule-base");
    expect(persisted.ok()).toBe(true);
    const { rules } = (await persisted.json()) as RuleWorkspace;
    expect(rules).toMatchObject([
      {
        name: "DNS policy",
        ticketReference: "INC-474",
        expiryDate: "2099-02-01",
      },
    ]);
    const cell = page.getByRole("gridcell", {
      name: /^DNS policy/,
    });
    await expect(cell).toBeVisible();
    if (!german)
      await expect(
        page.getByRole("gridcell", { name: "—", exact: true }),
      ).toBeVisible();
    await page
      .getByRole("button", {
        name: german
          ? "Rule-Details · DNS policy"
          : "Rule details · DNS policy",
        exact: true,
      })
      .click();
    await expect(expiry).toHaveValue("2099-02-01");
    await expiry.focus();
    await expiry.press("Delete");
    await name.focus();
    await expect(expiry).toHaveAccessibleDescription(badDate);
    await dialog
      .getByRole("button", { name: german ? "Schließen" : "Close" })
      .click();
    await page
      .getByRole("button", {
        name: german
          ? "Rule-Details · DNS policy"
          : "Rule details · DNS policy",
        exact: true,
      })
      .click();
    await expect(expiry).toHaveValue("2099-02-01");
    await expiry.fill("");
    await expect(
      dialog.getByLabel(german ? "Ticket-Referenz" : "Ticket reference"),
    ).toHaveValue("INC-474");
    await expect(
      dialog.getByLabel(german ? "Owner-Objekt-ID" : "Owner object ID"),
    ).toHaveValue("ops");
    await name.fill("DNS policy revised");
    await dialog
      .getByLabel(german ? "Kommentar" : "Comment")
      .fill("Scoped edit");
    await dialog
      .getByRole("button", { name: german ? "Fertig" : "Done" })
      .click();
    await expect(dialog).toHaveCount(0);
    await page.reload();
    await page
      .getByRole("button", {
        name: german
          ? "Rule-Details · DNS policy revised"
          : "Rule details · DNS policy revised",
        exact: true,
      })
      .click();
    await expect(expiry).toHaveValue("");
    await dialog
      .getByRole("button", { name: german ? "Fertig" : "Done" })
      .click();
    await page.getByRole("link", { name: "Change sets" }).click();
    const currentSet = page.getByRole("complementary", {
      name: german ? "Aktuelles Change set" : "Current Change set",
      exact: true,
    });
    page.once("dialog", (alert) => alert.accept());
    const [discarded] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().method() === "DELETE" &&
          new URL(response.url()).pathname === "/api/change-sets/current",
      ),
      currentSet
        .getByRole("button", {
          name: german ? "Verwerfen" : "Discard",
          exact: true,
        })
        .click(),
    ]);
    expect(discarded.status()).toBe(204);
    await expect(
      page.getByText(
        german ? "Kein aktuelles Change set." : "No current Change set.",
      ),
    ).toBeVisible();
    await page.getByRole("link", { name: "Rules", exact: true }).click();
    await expect(page.locator(".ag-overlay-no-rows-center")).toHaveText(
      german ? "Noch keine Rules." : "No Rules yet.",
    );
  });
}
