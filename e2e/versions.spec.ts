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
  await page.getByRole("link", { name: "Tool paths" }).click();
  await expect(
    page.getByText("192.0.2.4 → 198.51.100.53 · UDP/53"),
  ).toBeVisible();
  await page.getByRole("button", { name: "Add Tool path" }).click();
  for (const [side, address] of [
    ["Source", "10.0.0.0/24"],
    ["Destination", "10.0.0.7"],
  ] as const) {
    const endpoint = page.getByRole("group", { name: side, exact: true });
    await endpoint.getByLabel("IP address").fill(address);
    await endpoint.getByLabel("Managed NSG ID").fill("nsg-a");
  }
  await page.getByRole("button", { name: "Save Tool paths" }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "Tool paths saved." }),
  ).toBeVisible();
  await page.reload();
  await expect(
    page
      .getByRole("group", { name: "Source", exact: true })
      .getByLabel("IP address"),
  ).toHaveValue("10.0.0.0/24");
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
  for (const [name, warning] of [
    [
      "Current Change set",
      "This Commit closes a Tool path. Review the flows and confirm with a reason.",
    ],
    [
      "Aktuelles Change set",
      "Dieser Commit schließt einen Tool Path. Die Flows prüfen und die Schließung mit Begründung bestätigen.",
    ],
  ] as const) {
    if (name === "Aktuelles Change set")
      await page.getByRole("button", { name: "Deutsch" }).click();
    const bar = page.getByRole("complementary", { name });
    await expect(bar.getByRole("alert")).toBeVisible();
    await expect(bar.getByRole("alert")).toHaveText(warning);
    await expect(
      bar.getByRole("button", { name: "Commit", exact: true }),
    ).toHaveAccessibleDescription(warning);
    await expect(page.getByRole("dialog")).toHaveCount(0);
  }
  await page.getByRole("button", { name: "English" }).click();
  await page.getByRole("button", { name: "Commit", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Commit Change set" });
  const publish = dialog.getByRole("button", { name: "Create Version" });
  await expect(publish).toBeDisabled();
  await dialog.getByLabel("Description").fill("Close outbound public access");
  await dialog.getByLabel("Ticket reference (optional)").fill("NET-64");
  await expect(dialog.getByText(/Closes \(allow → deny\)/)).toBeVisible();
  await expect(publish).toBeDisabled();
  await dialog.getByLabel("I confirm the listed Tool path closures.").check();
  await expect(publish).toBeDisabled();
  await dialog
    .getByLabel("Reason for closing these Tool paths")
    .fill("DNS has moved to the replacement subnet.");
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
  await page.goto("/#/admin/tool-paths");
  await expect(
    page.getByRole("heading", { name: "Aus dem Deployment (read-only)" }),
  ).toBeVisible();
  await expect(page.getByLabel("IP-Adresse").first()).toHaveValue(
    "10.0.0.0/24",
  );
  await page.getByRole("button", { name: "Tool Path entfernen" }).click();
  await page.getByRole("button", { name: "Tool Paths speichern" }).click();
  await expect(page.getByText("Tool Paths gespeichert.")).toBeVisible();
  await expect(
    page.getByText("192.0.2.4 → 198.51.100.53 · UDP/53"),
  ).toBeVisible();
  await page.goto("/#/versions");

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
