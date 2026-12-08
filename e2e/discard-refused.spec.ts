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
}

for (const status of [409, 500])
  test(`says that Discard failed when the API answers ${String(status)}`, async ({
    page,
  }) => {
    await page.goto("/");
    await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
    await page.getByRole("link", { name: "Test Rule editor" }).click();
    await expect(page.getByRole("searchbox")).toBeVisible();
    await draftWithRule(page, "discard-refused-" + String(status));
    await page.reload();
    const bar = page.getByRole("complementary", {
      name: "Current Change set",
    });
    const discard = bar.getByRole("button", { name: "Discard", exact: true });
    await expect(discard).toBeEnabled({ timeout: 15000 });
    await page.route("**/api/change-sets/current", (route) =>
      route.request().method() === "DELETE"
        ? route.fulfill({ status, json: { reason: "unknown" } })
        : route.fallback(),
    );
    page.on("dialog", (dialog) => void dialog.accept());
    const refused = page.waitForResponse(
      (r) =>
        r.request().method() === "DELETE" &&
        new URL(r.url()).pathname === "/api/change-sets/current",
    );
    await discard.click();
    expect((await refused).status()).toBe(status);
    // The draft stays, so the person must learn that nothing was discarded.
    await expect(discard).toBeVisible();
    await expect(bar.getByRole("alert")).toBeVisible();
  });
