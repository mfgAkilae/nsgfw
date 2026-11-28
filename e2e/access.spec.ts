import { expect, test } from "@playwright/test";

const origin =
  "http://127.0.0.1:" + (process.env.NSGFW_ACCESS_TEST_PORT ?? "18082");
test.use({ baseURL: origin });
test("an admin assigns a scoped viewer group and the viewer reads the console in English and German", async ({
  page,
  browser,
}) => {
  await page.goto("/auth/login");
  await page.getByRole("link", { name: "Access administrator" }).click();
  await page.goto("/#/admin/access");
  await page
    .getByRole("button", { name: "App networks (0)", exact: true })
    .click();
  await page.getByLabel("Object type").selectOption("group");
  await page.getByLabel("Search Entra by name").fill("Network");
  await page.getByRole("button", { name: /Network readers ·/ }).click();
  await page.getByLabel("Role", { exact: true }).selectOption("viewer");
  await page.getByRole("button", { name: "Assign Role", exact: true }).click();
  await expect(page.getByText(/Assigned here/)).toBeVisible();
  await page.getByRole("button", { name: "Deutsch" }).click();
  await expect(
    page.getByRole("heading", { name: "Rollenzuweisungen" }),
  ).toBeVisible();
  const viewer = await browser.newContext({ baseURL: origin });
  try {
    const console = await viewer.newPage();
    await console.goto("/auth/login");
    await console.getByRole("link", { name: "Scoped viewer" }).click();
    await expect(console.getByText(/Viewer · Read only/)).toBeVisible();
    await expect(
      console.getByRole("searchbox", { name: "Search Rules" }),
    ).toBeVisible();
    await expect(console.getByRole("button", { name: "New Rule" })).toHaveCount(
      0,
    );
    await expect(console.getByRole("checkbox")).toHaveCount(0);
    await console.getByRole("button", { name: "Deutsch" }).click();
    await expect(console.getByText(/Leser · Nur lesen/)).toBeVisible();
    await console.goto("/#/versions");
    await expect(
      console
        .getByRole("cell", { name: "V0" })
        .or(console.getByRole("rowheader", { name: "V0" })),
    ).toBeVisible();
    await expect(console.locator("a[download]")).toHaveCount(0);
    await console.goto("/#/objects");
    await expect(console.getByRole("table")).toBeVisible();
    await expect(
      console.getByRole("button", { name: "Neues Object" }),
    ).toHaveCount(0);
    await page.getByRole("button", { name: "Entfernen" }).click();
    await expect(page.getByText("Keine Zuweisungen")).toBeVisible();
    await console.reload();
    await expect(
      console.getByText("access@example.test", { exact: true }),
    ).toBeVisible();
  } finally {
    await viewer.close();
  }
});
