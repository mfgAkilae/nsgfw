import { expect, test } from "@playwright/test";
import { coverageGroup, homeVnet } from "./coverage-fixture.js";

const origin = "http://127.0.0.1:" + (process.env.COVERAGE_PORT ?? "18090");
test.use({ baseURL: origin });
test("Viewer and Editor see global Rule numbers, scoped Zones and private overlap in English and German", async ({
  page,
  browser,
}) => {
  await page.goto("/auth/login");
  await page.getByRole("link", { name: "Test administrator" }).click();
  async function grant(role: "viewer" | "editor") {
    const response = await page.request.put("/api/access/assignments", {
      headers: { origin },
      data: {
        scope: "vnet:" + homeVnet,
        kind: "group",
        principalId: coverageGroup,
        role,
      },
    });
    expect(response.status()).toBe(204);
  }
  await grant("viewer");
  const context = await browser.newContext({ baseURL: origin });
  try {
    const ui = await context.newPage();
    await ui.goto("/auth/login");
    await ui.getByRole("link", { name: "Scoped viewer" }).click();
    await expect(
      ui.getByText("You see 2 of 4 Rules under your current access."),
    ).toBeVisible();
    await expect(
      ui
        .getByRole("row", { name: /Sandbox HTTPS/ })
        .getByRole("gridcell", { name: "4", exact: true }),
    ).toBeVisible();
    for (const [id, count] of Object.entries({
      "local-a": "23",
      "local-b": "0",
    })) {
      await expect(
        ui.locator(`.ag-row[row-id="${id}"] [col-id="hits"]`),
      ).toHaveText(count);
    }
    await expect(
      ui.locator('.ag-row[row-id="local-a"] [col-id="hits"]'),
    ).toHaveAttribute("title", /Last updated/);
    await expect(ui.getByText("Production HTTPS", { exact: true })).toHaveCount(
      0,
    );
    await expect(ui.getByRole("button", { name: "New Rule" })).toHaveCount(0);
    await ui.getByRole("button", { name: "Deutsch" }).click();
    await expect(
      ui.getByText("Mit deinem aktuellen Zugriff siehst du 2 von 4 Rules."),
    ).toBeVisible();
    await expect(ui.getByRole("button", { name: "Neue Rule" })).toHaveCount(0);
    await ui.getByRole("button", { name: "English" }).click();
    await ui.getByRole("link", { name: "Zones", exact: true }).click();
    const details = ui.getByRole("link", { name: "App subnet", exact: true });
    await expect(details).toBeVisible();
    await expect(
      ui.getByRole("link", { name: "Production", exact: true }),
    ).toHaveCount(0);
    await details.click();
    const rules = ui.getByRole("tabpanel", { name: "Rules" });
    await expect(
      rules.getByRole("rowheader", { name: /^#4 .*Sandbox HTTPS$/ }),
    ).toBeVisible();
    await expect(
      rules.getByText("Production HTTPS", { exact: false }),
    ).toHaveCount(0);
    await grant("editor");
    await ui.goto("/#/rules");
    await ui.reload();
    await ui.getByRole("button", { name: "New Rule" }).click();
    const dialog = ui.getByRole("dialog");
    await dialog
      .getByLabel("Name", { exact: true })
      .fill("Sandbox to production");
    await dialog
      .getByLabel("Source", { exact: true })
      .selectOption("fixture-zone");
    await dialog
      .getByLabel("Destination", { exact: true })
      .selectOption("remote");
    await dialog.getByLabel("Service", { exact: true }).selectOption("https");
    await dialog.getByRole("button", { name: "Add Rule" }).click();
    await expect(
      ui.getByText("Production HTTPS", { exact: true }),
    ).toBeVisible();
    await expect(
      ui.locator('.ag-row[row-id="prod-https"] [col-id="hits"]'),
    ).toHaveText("—");
    await expect(ui.getByText(/Through your Change set/)).toBeVisible();
    await expect(ui.getByText("Production DNS", { exact: true })).toHaveCount(
      0,
    );
    await ui.getByRole("button", { name: "Deutsch" }).click();
    await expect(
      ui.getByText("Mit deinem aktuellen Zugriff siehst du 4 von 5 Rules."),
    ).toBeVisible();
    await expect(ui.getByText(/Über dein Change set/)).toBeVisible();
    await ui.goto("/#/objects");
    const row = ui.getByRole("row").filter({
      has: ui.getByRole("cell", { name: "Production", exact: true }),
    });
    await expect(row).toBeVisible();
    await expect(row).not.toContainText("10.29.0.0");
    await expect(row.getByRole("cell").last()).toHaveText("2");
  } finally {
    await context.close();
  }
});
