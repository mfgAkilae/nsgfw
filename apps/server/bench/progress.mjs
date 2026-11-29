import { chromium, expect } from "@playwright/test";
import assert from "node:assert/strict";
import { session, rule } from "./estate.mjs";

// A separate editor after the timed waves. The browser sees the same refresh
// event as a successful editor write and polls the real DraftBar endpoint.
export async function verifyProgress(origin, db) {
  const { cookie } = await session(db, "ui-progress");
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ locale: "en-US" });
    await context.addCookies([
      {
        name: "__Host-nsgfw-session",
        value: cookie.split("=")[1],
        url: origin.replace("http:", "https:") + "/",
        secure: true,
        httpOnly: true,
      },
    ]);
    const page = await context.newPage();
    await page.goto(origin);
    await expect(
      page.getByRole("button", { name: "New Rule", exact: true }),
    ).toBeVisible();
    const workspace = await globalThis.fetch(origin + "/api/rule-base", {
      headers: { cookie },
    });
    const { token } = await workspace.json();
    const edit = rule(
      "ui-progress",
      Array.from({ length: 201 }, (_, i) => "z" + i),
      ["a101"],
    );
    const written = await globalThis.fetch(origin + "/api/rules/" + edit.id, {
      method: "PUT",
      headers: {
        cookie,
        origin: "https://bench.invalid",
        "content-type": "application/json",
      },
      body: JSON.stringify({ verb: "create", token, rule: edit }),
    });
    assert.equal(written.status, 200);
    await page.evaluate(() =>
      globalThis.dispatchEvent(new globalThis.Event("nsgfw:draft-changed")),
    );
    const bar = page.getByRole("complementary", { name: "Current Change set" });
    await expect(
      bar.getByText("Computing Preview…", { exact: true }),
    ).toBeVisible({ timeout: 5000 });
    await expect(bar).toContainText("201 NSGs", { timeout: 60000 });
    console.log(
      JSON.stringify({
        phase: "chromium",
        progress: "Computing Preview…",
        ready: 201,
      }),
    );
  } finally {
    await browser.close();
  }
}
