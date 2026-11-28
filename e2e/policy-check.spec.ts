import { expect, test } from "@playwright/test";
test.use({
  baseURL: "http://127.0.0.1:" + (process.env.POLICY_FIXTURE_PORT ?? "18106"),
});
test("shows the Azure assignment, effective Deny and reason in Review", async ({
  page,
}) => {
  await page.goto("/auth/login");
  await page.getByRole("link", { name: "Test Rule editor" }).click();
  await page.getByRole("link", { name: "Zones", exact: true }).click();
  await page.getByRole("button", { name: "Candidates", exact: true }).click();
  await page.getByRole("button", { name: "blue", exact: true }).click();
  const form = page.getByRole("dialog");
  await form.getByLabel("Zone name", { exact: true }).fill("Policy check");
  await form.getByRole("button", { name: "Add Zone to Change set" }).click();
  await expect(form).toHaveCount(0);
  await page.getByRole("button", { name: "Review", exact: true }).click();
  const review = page.getByRole("dialog", { name: "Review" });
  const response = page.waitForResponse((r) =>
    r.url().endsWith("/policy-check"),
  );
  await review.getByRole("button", { name: "Check Azure Policy" }).click();
  const checked = await response;
  expect(checked.status()).toBe(200);
  expect(checked.headers()["cache-control"]).toBe("no-store");
  const payload = (await checked.json()) as {
    blocked: boolean;
    findings: unknown[];
  };
  expect(payload).toMatchObject({
    blocked: true,
    findings: [
      {
        effect: "Deny",
        displayName: "Subnet guardrail",
        reason: "Management access requires an exception.",
      },
    ],
  });
  const origin = new URL(checked.url()).origin;
  const current = (await (
    await page.request.get("/api/change-sets/current/preview")
  ).json()) as { setId: string; revision: number; token: string };
  const commit = await page.request.post("/api/versions", {
    headers: { origin },
    data: {
      setId: current.setId,
      revision: current.revision,
      token: current.token,
      description: "Check policy gate",
    },
  });
  expect(commit.status()).toBe(409);
  expect(await commit.json()).toMatchObject({ reason: "precheckFailed" });
  const stale = new URL(checked.url());
  stale.pathname = stale.pathname.replace(
    /\/\d+\/policy-check$/,
    "/2147483647/policy-check",
  );
  const expiredRevision = await page.request.post(stale.href, {
    headers: { origin: stale.origin },
  });
  expect(expiredRevision.status()).toBe(409);
  expect(
    (
      await page.request.post(checked.url(), {
        headers: { origin: "http://untrusted.invalid" },
      })
    ).status(),
  ).toBe(403);
  await expect(review).toContainText("Azure Policy blocks this Commit.");
  await expect(review).toContainText("Deny · Subnet guardrail");
  await expect(review).toContainText(
    "Management access requires an exception.",
  );
});
