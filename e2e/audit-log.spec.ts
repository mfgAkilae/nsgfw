import { test, expect } from "@playwright/test";
test.use({ baseURL: "http://127.0.0.1:18082" });
test("opens the signed-in administrator's Audit log, filters an edit and inspects its hashes", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Test Rule editor" }).click();
  await page.getByRole("button", { name: "New Rule" }).click();
  const panel = page.getByRole("dialog");
  await panel.getByLabel("Name", { exact: true }).fill("Audit browser fixture");
  await panel
    .getByLabel("Source", { exact: true })
    .selectOption("fixture-zone");
  await panel
    .getByLabel("Destination", { exact: true })
    .selectOption("builtin:any-address");
  await panel.getByRole("button", { name: "Add Rule" }).click();
  await expect(panel).toBeHidden();
  await page.getByRole("link", { name: "Admin", exact: true }).click();
  await page.getByRole("link", { name: "Audit log" }).click();
  await page
    .getByLabel("Search person, subject, ticket or text")
    .fill("Audit browser fixture");
  await page.getByRole("button", { name: "Apply filters" }).click();
  const action = page
    .getByRole("row")
    .filter({ hasText: "Audit browser fixture" })
    .getByRole("button", { name: "Create Rule" });
  await action.click();
  const detail = page.getByRole("dialog", { name: "Entry details" });
  await expect(detail).toContainText("zone:fixture-zone");
  await expect(
    detail.locator("dd").filter({ hasText: /^[a-f0-9]{64}$/ }),
  ).toHaveCount(2);
  await detail.getByText("JSON entry").click();
  await expect(detail.locator("pre")).toContainText('"previousHash"');
  await detail.getByRole("button", { name: "Close details" }).click();
  await page.getByLabel("Scope", { exact: true }).fill("zone:unknown");
  await page.getByRole("button", { name: "Apply filters" }).click();
  await expect(page.getByText("No matching audit entries.")).toBeVisible();
});
