import { expect, test, type Page } from "@playwright/test";
import type { RuleWorkspace } from "../apps/web/src/rule-api.js";
const base =
  "http://127.0.0.1:" + (process.env.SCHEDULE_FIXTURE_PORT ?? "18126");
test.use({ baseURL: base, viewport: { width: 1500, height: 900 } });

async function signIn(tab: Page, person = "Test Rule editor") {
  await tab.goto("/");
  await tab.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await tab.getByRole("link", { name: person }).click();
  await expect(tab.getByRole("searchbox")).toBeVisible();
}

async function openReview(tab: Page, setId: string) {
  await tab.goto("/#/inbox");
  await tab.reload();
  await tab
    .getByRole("region", { name: "Waiting for you" })
    .getByRole("listitem")
    .filter({ hasText: setId.slice(0, 8) })
    .getByRole("button", { name: "Review", exact: true })
    .click();
  const review = tab.getByRole("dialog", { name: "Review", exact: true });
  const approve = review.getByRole("button", { name: "Approve", exact: true });
  await expect(approve).toBeEnabled({ timeout: 15000 });
  return { review, approve };
}

test("accepts one Approve per click until the Review list shows it", async ({
  page,
  browser,
}) => {
  test.setTimeout(60000);
  const ctx = await browser.newContext({ baseURL: base }),
    adminCtx = await browser.newContext({ baseURL: base }),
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

    await test.step("an open Review keeps the typed comment", async () => {
      // This sign-in is too old to approve, so Approve asks for a new one.
      const admin = await adminCtx.newPage();
      await signIn(admin, "Access administrator");
      const open = await openReview(admin, setId);
      const comment = open.review.getByLabel("Rejection reason");
      await comment.fill("Typed reason");
      // One failed Inbox poll keeps the Review and the list behind it.
      await admin.route(
        "**/api/me/inbox",
        (route) => route.fulfill({ status: 503 }),
        { times: 1 },
      );
      const unavailable = admin.getByText("The inbox could not be loaded.");
      await expect(unavailable).toBeVisible({ timeout: 10000 });
      await expect(comment).toHaveValue("Typed reason");
      await expect(unavailable).toHaveCount(0, { timeout: 10000 });
      await expect(comment).toHaveValue("Typed reason");
      await open.approve.click();
      const confirm = admin.getByRole("dialog", { name: "Confirm sign-in" });
      await expect(confirm).toBeVisible();
      await admin.keyboard.press("Escape");
      await expect(confirm).toHaveCount(0);
      await expect(comment).toHaveValue("Typed reason");
    });

    const { approve } = await openReview(reviewer, setId);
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
    await adminCtx.close();
  }
});
