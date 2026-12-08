import { expect, test, type Page } from "@playwright/test";
import type { RuleWorkspace } from "../apps/web/src/rule-api.js";
const base =
  "http://127.0.0.1:" + (process.env.SCHEDULE_FIXTURE_PORT ?? "18126");
test.use({ baseURL: base, viewport: { width: 1500, height: 900 } });

async function signIn(tab: Page) {
  await tab.goto("/");
  await tab.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await tab.getByRole("link", { name: "Test Rule editor" }).click();
  await expect(tab.getByRole("searchbox")).toBeVisible();
}

test("accepts one Approve per click until the Review list shows it", async ({
  page,
  browser,
}) => {
  test.setTimeout(60000);
  const ctx = await browser.newContext({ baseURL: base }),
    reviewer = await ctx.newPage();
  try {
    await signIn(page);
    await signIn(reviewer);
    const ws = (await (
      await page.request.get("/api/rule-base")
    ).json()) as RuleWorkspace;
    const name = "approve-once";
    const created = await page.request.put("/api/rules/" + name, {
      headers: { origin: base },
      data: {
        token: ws.token,
        verb: "create",
        rule: {
          id: name,
          name,
          source: ["fixture-zone"],
          destination: ["fixture-zone"],
          service: ["builtin:any-service"],
          owner: { kind: "group", id: "ops" },
          enabled: true,
          action: "deny",
          comment: "",
          ticketReference: "",
        },
      },
    });
    expect(created.status(), await created.text()).toBe(200);
    await expect
      .poll(
        async () =>
          (
            (await (
              await page.request.get("/api/change-sets/current/preview")
            ).json()) as { summary?: { status: string } }
          ).summary?.status,
        { timeout: 15000 },
      )
      .toBe("ready");
    const { setId } = (await (
      await page.request.get("/api/change-sets/current/preview")
    ).json()) as { setId: string };
    await page.reload();
    await page.getByRole("button", { name: "Review", exact: true }).click();
    const review = page.getByRole("dialog");
    await review.getByLabel("Description", { exact: true }).fill(name);
    await review.getByRole("button", { name: "Submit", exact: true }).click();
    await expect(
      review.getByRole("heading", { name: "Submitted", exact: true }),
    ).toBeVisible({ timeout: 15000 });

    await reviewer.goto("/#/inbox");
    await reviewer.reload();
    await reviewer
      .getByRole("region", { name: "Waiting for you" })
      .getByRole("listitem")
      .filter({ hasText: setId.slice(0, 8) })
      .getByRole("button", { name: "Review", exact: true })
      .click();
    const decision = reviewer.getByRole("dialog");
    const approve = decision.getByRole("button", {
      name: "Approve",
      exact: true,
    });
    await expect(approve).toBeEnabled({ timeout: 15000 });
    // A slow read of the Review list keeps the approved entry on screen.
    await reviewer.route("**/api/change-sets/reviews", async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 4000));
      await route.fallback();
    });
    const decisions: string[] = [];
    reviewer.on("request", (request) => {
      if (request.method() === "POST" && request.url().endsWith("/decision"))
        decisions.push(request.url());
    });
    const answer = reviewer.waitForResponse(
      (r) => r.request().method() === "POST" && r.url().endsWith("/decision"),
    );
    await approve.click();
    expect((await answer).status()).toBe(204);
    // The Approval is recorded; a second click would record and audit it again.
    await expect(approve).toBeDisabled({ timeout: 2000 });
    expect(decisions).toHaveLength(1);
  } finally {
    await ctx.close();
  }
});
