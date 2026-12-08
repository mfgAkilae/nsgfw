import { expect, test, type Page } from "@playwright/test";
import type { RuleWorkspace } from "../apps/web/src/rule-api.js";
const base =
  "http://127.0.0.1:" + (process.env.SCHEDULE_FIXTURE_PORT ?? "18126");
test.use({ baseURL: base, viewport: { width: 1500, height: 900 } });

async function draftWithRule(page: Page, id: string) {
  const ws = (await (
    await page.request.get("/api/rule-base")
  ).json()) as RuleWorkspace;
  const result = await page.request.put("/api/rules/" + id, {
    headers: { origin: base },
    data: {
      token: ws.token,
      verb: "create",
      rule: {
        id,
        name: id,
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
  expect(result.status(), await result.text()).toBe(200);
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
}

test("renders nothing for managed ASG changes the reader cannot see", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Test Rule editor" }).click();
  await expect(page.getByRole("searchbox")).toBeVisible();
  await draftWithRule(page, "review-hidden-asgs");
  // projectPreview (packages/db/src/preview-projection.ts) keeps
  // `managedAsgs` as an empty list when every changed group's members are
  // outside the reader's Scopes.
  await page.route("**/api/change-sets/*/previews/*", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await route.fetch();
    const body = (await response.json()) as {
      artifact: { preview?: Record<string, unknown> } | null;
    };
    if (body.artifact?.preview) body.artifact.preview.managedAsgs = [];
    await route.fulfill({ response, json: body });
  });
  await page.reload();
  await page.getByRole("button", { name: "Review", exact: true }).click();
  const review = page.getByRole("dialog", { name: "Review" });
  await expect(review.getByRole("heading", { name: "Edits" })).toBeVisible({
    timeout: 15000,
  });
  const stray = await review.evaluate((dialog) =>
    Array.from(dialog.childNodes)
      .filter((node) => node.nodeType === Node.TEXT_NODE)
      .map((node) => node.textContent?.trim())
      .filter(Boolean),
  );
  expect(stray).toEqual([]);
});
