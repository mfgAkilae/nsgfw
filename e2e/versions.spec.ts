import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";

test.use({ baseURL: "http://127.0.0.1:18084" });
test("publishes a described Change set, reopens its Version and compares the stored Rule", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Test Rule editor" }).click();
  await page.goto("/#/admin/environments");
  const level = page.getByLabel("Instance Approval level");
  await expect(level).toHaveValue("four-eyes");
  await level.selectOption("none");
  await page.getByRole("button", { name: "Save Approval level" }).click();
  await expect(
    page.getByText("Approval level saved.", { exact: true }),
  ).toBeVisible();
  await page.goto("/#/rules");
  await page.getByRole("button", { name: "New Rule" }).click();
  const editor = page.getByRole("dialog");
  await editor.getByLabel("Name", { exact: true }).fill("Deny public traffic");
  await editor.getByLabel("Action", { exact: true }).selectOption("deny");
  await editor
    .getByLabel("Source", { exact: true })
    .selectOption("fixture-zone");
  await editor
    .getByLabel("Destination", { exact: true })
    .selectOption("builtin:any-address");
  await editor.getByRole("button", { name: "Add Rule" }).click();
  await page.getByRole("button", { name: "Commit", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Commit Change set" });
  const publish = dialog.getByRole("button", { name: "Create Version" });
  await expect(publish).toBeDisabled();
  await dialog.getByLabel("Description").fill("Close outbound public access");
  await dialog.getByLabel("Ticket reference (optional)").fill("NET-64");
  await publish.click();
  await expect(page).toHaveURL(/#\/versions$/);
  const row = page
    .getByRole("row")
    .filter({ hasText: "Close outbound public access" });
  await expect(row).toContainText("Test administrator");
  await expect(row).toContainText("NET-64");
  await expect(row).toContainText("V1");
  const downloading = page.waitForEvent("download");
  await row
    .getByRole("link", { name: "Export V1 as JSON", exact: true })
    .click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe("nsgfw-v1.json");
  expect(
    JSON.parse(await readFile(await download.path(), "utf8")),
  ).toMatchObject({
    format: 1,
    version: 1,
    commit: { ticket: "NET-64" },
    rules: [expect.objectContaining({ name: "Deny public traffic" })],
  });
  await page.reload();
  const changed = page.locator(".version-history details").filter({
    has: page.locator("summary", { hasText: "rule · Deny public traffic" }),
  });
  await changed.locator("summary").click();
  await expect(changed).toContainText("Deny public traffic");
  await page.getByLabel("From Version").selectOption("1");
  await expect(
    page.getByText("These Versions have the same stored values."),
  ).toBeVisible();
  await page.getByRole("button", { name: "Deutsch" }).click();
  await expect(
    row.getByRole("link", { name: "V1 als JSON exportieren" }),
  ).toBeVisible();
  await expect(
    page.getByText("Beide Versions enthalten dieselben gespeicherten Werte."),
  ).toBeVisible();
  await page.getByLabel("Von Version").selectOption("0");
  await expect(
    page
      .locator(".version-history details summary")
      .filter({ hasText: /rule · / })
      .first(),
  ).toBeVisible();

  await expect(
    page.getByRole("button", { name: "Revert für Commit V1" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "English" }).click();
  for (const [action, description] of [
    ["Revert Commit V1", "Undo public policy"],
    ["Restore to V1", "Restore public policy"],
  ] as const) {
    await page.getByRole("button", { name: action, exact: true }).click();
    const setup = page.getByRole("dialog", { name: action, exact: true });
    await setup.getByRole("button", { name: "Create Change set" }).click();
    const review = page.getByRole("dialog", { name: "Review", exact: true });
    await expect(review).toContainText(action);
    await expect(review).toContainText("Deny public traffic");
    await review.getByRole("button", { name: "Close Review" }).click();
    await page.getByRole("button", { name: "Commit", exact: true }).click();
    await dialog.getByLabel("Description").fill(description);
    await publish.click();
    await expect(
      page.getByRole("row").filter({ hasText: description }),
    ).toBeVisible();
  }
});

test("resumes the selected Approval level after interactive sign-in and saves directly with the fresh Session", async ({
  page,
}) => {
  await page.goto("/auth/login");
  await page.getByRole("link", { name: "Access administrator" }).click();
  await page.goto("/#/admin/environments");
  const setting = page.getByLabel("Instance Approval level");
  await expect(setting).toBeEnabled();
  const original = await setting.inputValue();
  const next = original === "none" ? "approver" : "none";
  await setting.selectOption(next);
  const save = page.getByRole("button", { name: "Save Approval level" });
  await save.click();
  const dialog = page.getByRole("dialog", { name: "Confirm sign-in" });
  await expect(dialog).toContainText("Instance Approval level");
  const abandoned = page.waitForEvent("popup");
  await dialog.getByRole("button", { name: "Sign in", exact: true }).click();
  await (await abandoned).close();
  await expect(dialog).toHaveCount(0);
  await save.click();
  const opened = page.waitForEvent("popup");
  await dialog.getByRole("button", { name: "Sign in", exact: true }).click();
  const popup = await opened;
  await popup.getByRole("link", { name: "Access administrator" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(
    page.getByText("Approval level saved.", { exact: true }),
  ).toBeVisible();
  await page.reload();
  await expect(setting).toHaveValue(next);
  await setting.selectOption(original);
  await save.click();
  await expect(
    page.getByText("Approval level saved.", { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});
