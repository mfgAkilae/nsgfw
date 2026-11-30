import { expect, test } from "@playwright/test";

test.use({
  baseURL: "http://127.0.0.1:" + (process.env.RETRANSLATION_PORT ?? "18136"),
});
test("reviews the exact engine difference and manually commits at Approval level none", async ({
  page,
}) => {
  await page.goto("/auth/login");
  await page
    .getByRole("link", { name: "Test administrator", exact: true })
    .click();
  await page.goto("/#/changes");
  await expect
    .poll(
      async () => {
        expect(
          (await page.request.post("/fixture/retranslation-worker")).ok(),
        ).toBe(true);
        const inbox = await page.request.get("/api/change-sets/reviews");
        return (
          (await inbox.json()) as {
            retranslation?: boolean;
            policyPending?: boolean;
          }[]
        ).some((e) => e.retranslation && !e.policyPending);
      },
      { timeout: 20000 },
    )
    .toBe(true);
  await page.reload();
  const entry = page
    .locator("p")
    .filter({ has: page.getByText("Re-translation", { exact: false }) })
    .filter({ has: page.getByRole("button", { name: "Review", exact: true }) });
  await entry.getByRole("button", { name: "Review", exact: true }).click();
  const review = page.getByRole("dialog");
  await review.locator("summary").filter({ hasText: "nsg" }).first().click();
  await expect(review).toContainText("historical-deny-all-in");
  await expect(review).toContainText("nsgfw-denyall-in");
  await expect(
    review.getByRole("button", { name: "Reject", exact: true }),
  ).toHaveCount(0);
  const publication = page.waitForResponse(
    (r) => r.url().endsWith("/api/versions") && r.request().method() === "POST",
  );
  await review
    .getByRole("button", { name: "Create Version", exact: true })
    .click();
  expect((await publication).status()).toBe(201);
  await expect(entry).toHaveCount(0);
  await page.goto("/#/versions");
  await expect(
    page.getByRole("row").filter({ hasText: "Re-translation" }),
  ).toBeVisible();
});
