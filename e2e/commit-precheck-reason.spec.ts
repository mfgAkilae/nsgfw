import { expect, test } from "@playwright/test";
const baseURL =
  "http://127.0.0.1:" + (process.env.POLICY_FIXTURE_PORT ?? "18106");
test.use({ baseURL });

test("names the failed Stage 1 pre-check instead of a stale Change set in the Commit dialog", async ({
  page,
}) => {
  await page.goto("/auth/login");
  await page.getByRole("link", { name: "Test Rule editor" }).click();
  await page.getByRole("link", { name: "Zones", exact: true }).click();
  await page.getByRole("button", { name: "Candidates", exact: true }).click();
  await page.getByRole("button", { name: "blue", exact: true }).click();
  const form = page.getByRole("dialog");
  await form.getByLabel("Zone name", { exact: true }).fill("Precheck reason");
  await form.getByRole("button", { name: "Add Zone to Change set" }).click();
  await expect(form).toHaveCount(0);
  const bar = page.getByRole("complementary", { name: /Current Change set/i });
  const commit = bar.getByRole("button", { name: "Commit", exact: true });
  await expect(commit).toBeEnabled({ timeout: 15000 });
  await commit.click();
  const dialog = page.getByRole("dialog", { name: "Commit Change set" });
  await dialog
    .getByLabel("Description", { exact: true })
    .fill("Blocked by Azure Policy");
  const answer = page.waitForResponse(
    (r) =>
      r.request().method() === "POST" &&
      new URL(r.url()).pathname === "/api/versions",
  );
  await dialog.getByRole("button", { name: "Create Version" }).click();
  const refused = await answer;
  expect(refused.status()).toBe(409);
  const body = (await refused.json()) as { reason: string; detail: string };
  expect(body.reason).toBe("precheckFailed");
  expect(body.detail).toBeTruthy();
  const alert = dialog.getByRole("alert");
  // Reloading does not help: the pre-check fails again until the cause is
  // resolved, so the dialog must say what failed.
  await expect(alert).toContainText("Stage 1 pre-check failed.");
  await expect(alert).toContainText(body.detail);
  await expect(alert).not.toContainText("Reload and review");
});
