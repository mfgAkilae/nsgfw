import { expect, test } from "@playwright/test";

test.use({ baseURL: "http://127.0.0.1:18082" });

test("reviews the subnet policy and planned association, then restores the Preview after reload", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Test Rule editor" }).click();
  await page.getByRole("button", { name: "New Rule" }).click();
  const editor = page.getByRole("dialog");
  await editor.getByLabel("Name", { exact: true }).fill("Review subnet deny");
  await editor.getByLabel("Action", { exact: true }).selectOption("deny");
  await editor
    .getByLabel("Source", { exact: true })
    .selectOption("fixture-zone");
  await editor
    .getByLabel("Destination", { exact: true })
    .selectOption("builtin:any-address");
  await editor.getByRole("button", { name: "Add Rule" }).click();
  const bar = page.getByRole("complementary", { name: "Current Change set" });
  await expect(bar).toContainText("Computing Preview…");
  await expect(bar).toContainText("1 NSG · 2 write steps");
  await bar.getByRole("button", { name: "Review", exact: true }).click();
  const review = page.getByRole("dialog", { name: "Review", exact: true });
  await expect(review).toContainText("Review subnet deny");
  await review.locator("summary").filter({ hasText: "nsg-a" }).click();
  await expect(review).toContainText("outbound");
  await expect(review).toContainText("inbound");
  await expect(
    review.getByText("Create NSG · nsg-a", { exact: true }),
  ).toBeVisible();
  await expect(
    review.getByText("Update subnet association · subnet-a", { exact: true }),
  ).toBeVisible();
  await review.getByRole("button", { name: "Close Review" }).click();
  await page.reload();
  await expect(bar).toContainText("1 NSG · 2 write steps");
  await page.getByRole("link", { name: "Objects", exact: true }).click();
  await expect(bar).toBeVisible();
  await page.getByRole("button", { name: "Deutsch" }).click();
  const germanBar = page.getByRole("complementary", {
    name: "Aktuelles Change set",
  });
  await expect(germanBar).toContainText("1 NSG · 2 Write-Steps");
  await germanBar.getByRole("button", { name: "Review", exact: true }).click();
  await expect(
    page
      .getByRole("dialog")
      .getByText("Subnet Association ändern · subnet-a", { exact: true }),
  ).toBeVisible();
});
