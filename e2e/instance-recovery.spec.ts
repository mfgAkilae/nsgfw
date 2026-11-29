import { setTimeout as delay } from "node:timers/promises";
import { deploymentArm } from "../packages/azure/dist/index.js";
import { openDatabase, withRecoveryWrite } from "../packages/db/dist/index.js";
import { fakeCredential } from "../packages/azure/test/inventory-fixture.ts";
import { deploymentFixture } from "../packages/azure/test/deployment-fixture.ts";
import { expect } from "@playwright/test";
import { test } from "./isolated-settings.js";

test("requires fresh InstanceAdmin sign-in for manual Recovery and shows the reason to a refused visitor", async ({
  page,
  instanceSchema,
}) => {
  const reason = "Restore drill in Vienna";
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Access administrator" }).click();
  await page.goto("/#/admin/instance");
  const start = page.getByRole("button", { name: "Start Recovery mode" });
  await start.click();
  await page.getByRole("textbox", { name: "Reason for recovery" }).fill(reason);
  await start.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText(reason);
  const popup = page.context().waitForEvent("page");
  await dialog.getByRole("button", { name: "Sign in with Microsoft" }).click();
  const login = await popup;
  if (!process.env.DATABASE_URL)
    throw Error("Missing browser fixture database");
  const address = new URL(process.env.DATABASE_URL);
  address.searchParams.set("options", "-c search_path=" + instanceSchema);
  const peer = openDatabase(address.href);
  const id =
    "/subscriptions/00221100-0000-4000-8000-00000000f001/resourceGroups/fixture/providers/Microsoft.Network/networkSecurityGroups/fixture";
  const fixture = deploymentFixture("unused-subnet");
  let sent = () => {},
    release = () => {};
  const dispatched = new Promise<void>((resolve) => {
    sent = resolve;
  });
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const arm = deploymentArm(
    fakeCredential,
    { run: async (_scope, send) => (await send()).value },
    {
      async sendRequest(req) {
        const response = await fixture.transport.sendRequest(req);
        sent();
        await hold;
        return response;
      },
    },
  );
  const write = arm.write(
    id,
    null,
    {
      kind: "nsg",
      rules: [],
      tags: {},
      location: "eastus",
      flushConnection: false,
    },
    undefined,
    (send) => withRecoveryWrite(peer, "automatic", send),
  );
  try {
    await dispatched;
    expect(fixture.writes).toEqual([id]);
    const callback = login.waitForResponse(
      (r) => new URL(r.url()).pathname === "/auth/callback",
    );
    await Promise.all([
      login.getByRole("link", { name: "Access administrator" }).click(),
      (async () => {
        await expect
          .poll(
            async () =>
              (
                (await (
                  await page.request.get("/api/instance/recovery")
                ).json()) as { reason: string | null }
              ).reason,
          )
          .toBe(reason);
        // The activation has committed, but the original ARM response is still in flight.
        expect(
          await Promise.race([
            callback.then(() => "redirected"),
            delay(250, "pending"),
          ]),
        ).toBe("pending");
        release();
      })(),
    ]);
    const redirect = await callback;
    expect(redirect.status()).toBe(302);
    expect(redirect.headers().location).toMatch(/\/done$/);
  } finally {
    release();
    try {
      await write;
    } finally {
      await peer.destroy();
    }
  }
  await expect(
    page.getByRole("status").filter({ hasText: reason }),
  ).toBeVisible();
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Test guest" }).click();
  await expect(page.getByRole("status")).toContainText(reason);
  await expect(page.getByRole("status")).toContainText("access@example.test");
  expect(await page.getByRole("status").locator("time").innerText()).not.toBe(
    "",
  );
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Test administrator" }).click();
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: "Commits and Deployments are paused" }),
  ).toBeVisible();
  // The preceding API can still answer the expiry request during a rolling upgrade.
  await page.route("**/api/instance/rule-expiry", (route) =>
    route.fulfill({ json: { notices: [], prepared: [] } }),
  );
  const expiry = page.waitForResponse((r) =>
    r.url().endsWith("/api/instance/rule-expiry"),
  );
  await page.goto("/#/admin/health");
  await expiry;
  await expect(
    page.getByRole("heading", { name: "Recovery mode" }),
  ).toBeVisible();
});
