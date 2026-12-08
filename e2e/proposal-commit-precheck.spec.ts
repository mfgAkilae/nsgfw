import { expect } from "@playwright/test";
import { test } from "./isolated-settings.ts";

test.use({ retranslation: true });

test("names the failed Stage 1 pre-check when a Re-translation Commit is refused", async ({
  page,
}) => {
  test.setTimeout(60000);
  await page.goto("/auth/login");
  await page.getByRole("link", { name: "Test administrator" }).click();
  await expect
    .poll(
      async () => {
        expect(
          (await page.request.post("/fixture/retranslation-worker")).ok(),
        ).toBe(true);
        const inbox = await page.request.get("/api/me/inbox");
        return ((await inbox.json()) as { kind: string }[]).find(
          (entry) => entry.kind === "proposalCommit",
        );
      },
      { timeout: 20000 },
    )
    .toMatchObject({ kind: "proposalCommit" });
  // POST /api/versions answers a failed Stage 1 pre-check with its cause
  // (packages/db/src/versions.ts, reason precheckFailed).
  const detail = "Azure Policy deny-public-ingress blocks rule allow-web.";
  await page.route("**/api/versions", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({
          status: 409,
          json: { reason: "precheckFailed", detail },
        })
      : route.continue(),
  );
  await page.goto("/");
  await page.getByRole("link", { name: /^Inbox \(\d+ waiting\)$/ }).click();
  await page
    .getByRole("region", { name: "Waiting for you" })
    .getByRole("listitem")
    .filter({ hasText: "Re-translation" })
    .getByRole("button", { name: "Review", exact: true })
    .click();
  const review = page.getByRole("dialog", { name: "Review", exact: true });
  const publish = review.getByRole("button", {
    name: "Create Version",
    exact: true,
  });
  await expect(publish).toBeEnabled();
  const refused = page.waitForResponse(
    (r) =>
      r.request().method() === "POST" &&
      new URL(r.url()).pathname === "/api/versions",
  );
  await publish.click();
  expect((await refused).status()).toBe(409);
  const alert = review.getByRole("alert");
  await expect(alert).toContainText("Stage 1 pre-check failed.");
  await expect(alert).toContainText(detail);
  await expect(alert).not.toContainText("Could not load the Rule workspace.");
});
