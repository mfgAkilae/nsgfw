import { test, expect } from "@playwright/test";

test.use({
  baseURL: "http://127.0.0.1:" + (process.env.INBOX_FIXTURE_PORT ?? "18108"),
});

test("opens the personal inbox in EN and DE, takes over and publishes an expired deny Rule", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Test administrator" }).click();

  await page
    .getByRole("link", { name: "Inbox (1 waiting)", exact: true })
    .click();
  await expect(page).toHaveURL(/#\/inbox$/);
  const inbox = page.getByRole("region", { name: "Waiting for you" });
  await expect(
    inbox.getByText("Expired deny Rule · prepared by the tool"),
  ).toBeVisible();
  await inbox
    .getByRole("button", { name: "Take over expiry Change set" })
    .click();
  const confirmation = page.getByRole("dialog", {
    name: "Take over expiry Change set",
  });
  await expect(confirmation).toContainText(
    "You become the owner and an Author.",
  );
  await confirmation.getByRole("button", { name: "Close" }).click();

  await page.getByRole("button", { name: "Deutsch" }).click();
  await expect(
    page.getByRole("link", { name: "Inbox (1 offen)", exact: true }),
  ).toBeVisible();
  const takeover = "Änderungspaket zum Regelablauf übernehmen";
  await page
    .getByRole("region", { name: "Wartet auf dich" })
    .getByRole("button", { name: takeover })
    .click();
  await page
    .getByRole("dialog", { name: takeover })
    .getByRole("button", { name: takeover })
    .click();
  await expect(
    page.getByRole("region", { name: "Wartet auf dich" }),
  ).toContainText("Bereit zum Commit");

  await page.getByRole("button", { name: "English" }).click();
  const bar = page.getByRole("complementary", { name: "Current Change set" });
  const commitButton = bar.getByRole("button", { name: "Commit", exact: true });
  await expect(commitButton).toBeEnabled();
  await inbox.getByRole("button", { name: "Review", exact: true }).click();
  const review = page.getByRole("dialog", { name: "Review", exact: true });
  await expect(
    review.getByRole("heading", { name: "Planned writes" }),
  ).toBeVisible();
  await review.getByRole("button", { name: "Close Review" }).click();
  await commitButton.click();
  const commit = page.getByRole("dialog", { name: "Commit Change set" });
  await commit.getByLabel("Description").fill("Publish the expired deny Rule");
  await commit.getByRole("button", { name: "Create Version" }).click();
  await expect(page).toHaveURL(/#\/versions$/);
  await expect(
    page.getByRole("link", { name: "Inbox (0 waiting)", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("row").filter({ hasText: "Publish the expired deny Rule" }),
  ).toContainText("V1");
});
