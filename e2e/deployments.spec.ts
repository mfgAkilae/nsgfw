import { expect, test } from "@playwright/test";

test.use({
  baseURL:
    "http://127.0.0.1:" + (process.env.DEPLOYMENT_FIXTURE_PORT ?? "18092"),
});
for (const language of ["en", "de"]) {
  test(
    "follows a Version into its Deployment and ordered writes in " + language,
    async ({ page }) => {
      const de = language === "de";
      await page.goto("/");
      await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
      await page.getByRole("link", { name: "Test Rule editor" }).click();
      if (de)
        await page
          .getByRole("button", { name: "Deutsch", exact: true })
          .click();
      const rail = page.getByRole("navigation", {
        name: de ? "Hauptnavigation" : "Primary navigation",
      });
      const deploymentEntry = rail.locator('a[href="#/deployments"]');
      await expect(deploymentEntry).toHaveCount(1);
      await expect(
        deploymentEntry.getByRole("img", {
          name: de
            ? "Ein Deployment ist fehlgeschlagen"
            : "A Deployment failed",
        }),
      ).toBeVisible();
      await deploymentEntry.click();
      const history = page.getByRole("table");
      await expect(history.getByRole("row")).toHaveCount(3);
      const idle = page.getByRole("button", { name: /Standby/ });
      await expect(idle).toContainText(
        de ? "Kein Deployment" : "No Deployment",
      );
      await idle.click();
      await expect(
        page.getByText(
          de
            ? "Keine Deployments in dieser Ansicht."
            : "No Deployments in this view.",
        ),
      ).toBeVisible();
      await page.getByRole("button", { name: /App networks/ }).click();
      await expect(history.getByRole("row")).toHaveCount(2);
      await expect(history).toContainText(
        de ? "1 von 2 bestätigt" : "1 of 2 confirmed",
      );
      const progress = history.getByRole("button", {
        name: de ? "1 von 2 bestätigt" : "1 of 2 confirmed",
      });
      await progress.click();
      await expect(history.locator("ol > li")).toHaveCount(2);
      await expect(history.locator("ol > li").last()).toContainText(
        "ARM HTTP 403",
      );
      // One failed poll says so and keeps the open history.
      const polls = "**/api/deployments";
      await page.route(polls, (route) => route.fulfill({ status: 503 }));
      const poll = () =>
        page.evaluate(() => {
          window.dispatchEvent(new Event("deploymentRetry"));
        });
      await poll();
      const failed = page.locator(".dep-panel").getByRole("alert");
      await expect(failed).toBeVisible();
      await expect(history.locator("ol > li")).toHaveCount(2);
      await page.unroute(polls);
      await poll();
      await expect(failed).toHaveCount(0);
      await expect(history.locator("ol > li")).toHaveCount(2);
      await progress.click();
      await history.getByRole("link", { name: /V1.*App networks/ }).click();
      const plan = page
        .getByRole("heading", { name: de ? "Schreibplan" : "Write plan" })
        .locator("..");
      const writes = plan.locator("ol > li");
      await expect(writes).toHaveCount(2);
      await expect(writes.nth(0)).toContainText("app-nsg");
      await expect(writes.nth(0)).toContainText(de ? "Bestätigt" : "Confirmed");
      await expect(writes.nth(0)).toContainText(
        de ? "Wartezeit: 10 s" : "Settle time: 10 s",
      );
      await expect(writes.nth(1)).toContainText(
        de
          ? /Nach .*networkSecurityGroups\/app-nsg/
          : /After .*networkSecurityGroups\/app-nsg/,
      );
      await expect(writes.nth(1)).toContainText("ARM HTTP 403");
      await page.reload();
      await expect(writes.nth(1)).toContainText(
        de ? "Fehlgeschlagen" : "Failed",
      );
      await rail.getByRole("link", { name: "Versions", exact: true }).click();
      const row = page
        .getByRole("row")
        .filter({ hasText: "Associate application subnet" });
      await expect(row).toContainText(
        de ? "Standby · Kein Deployment" : "Standby · No Deployment",
      );
      await expect(
        row.getByRole("link", {
          name: de ? "App networks · Ausstehend" : "App networks · Pending",
        }),
      ).toBeVisible();
      await row
        .getByRole("link", {
          name: de ? "West · Ausgerollt" : "West · Deployed",
        })
        .click();
      await expect(
        page.getByRole("heading", { name: "Version 1 · West" }),
      ).toBeVisible();
      await expect(writes).toHaveCount(1);
      await expect(writes.first()).toContainText("west-nsg");
    },
  );
}

test("retries a failed subnet in Chromium and retains the previous error after its confirmed readback", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Test Rule editor" }).click();
  await page.locator('a[href="#/deployments"]').click();
  await page.getByRole("link", { name: /V1.*App networks/ }).click();
  const write = page.locator("ol > li").filter({ hasText: "app-subnet" });
  await expect(write).toContainText("ARM HTTP 403");
  const accepted = page.waitForResponse(
    (res) => res.request().method() === "POST" && res.url().includes("/retry?"),
  );
  await write
    .getByRole("button", { name: /Retry this write|Diesen Write wiederholen/ })
    .click();
  expect((await accepted).status()).toBe(202);
  const endpoint = page
    .url()
    .split("#")[1]
    ?.replace("/deployments", "/api/deployments");
  if (!endpoint) throw Error("Missing Deployment URL");
  await expect
    .poll(
      async () =>
        (
          (await (await page.request.get(endpoint)).json()) as {
            status: string;
          }
        ).status,
      { timeout: 12000 },
    )
    .toBe("deployed");
  await page.reload();
  await expect(write).toContainText(/Confirmed|Bestätigt/);
  await expect(write).toContainText(/Previous failure|Vorheriger Fehler/);
  await expect(write).toContainText("ARM HTTP 403");
  await expect(write.getByRole("button")).toHaveCount(0);
});

for (const language of ["en", "de"]) {
  test(
    "shows a GET-confirmed rule difference through the Drift endpoint in " +
      language,
    async ({ page }) => {
      const de = language === "de";
      await page.goto("/");
      await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
      await page.getByRole("link", { name: "Test Rule editor" }).click();
      if (de)
        await page
          .getByRole("button", { name: "Deutsch", exact: true })
          .click();
      const rail = page.getByRole("navigation", {
        name: de ? "Hauptnavigation" : "Primary navigation",
      });
      const get = page.waitForResponse((response) =>
        response.url().endsWith("/api/deployments/drift"),
      );
      await rail.locator('a[href="#/deployments"]').click();
      expect((await get).status()).toBe(200);
      await page.getByRole("link", { name: "Drift (1)" }).click();
      await expect(
        page.getByRole("heading", { name: "app-nsg" }),
      ).toBeVisible();
      const field = page
        .getByRole("row")
        .filter({ hasText: "securityRules/nsgfw-r" });
      await expect(field.getByRole("cell").nth(0)).toContainText('"allow"');
      await expect(field.getByRole("cell").nth(1)).toContainText('"deny"');
      await expect(
        page.getByText(de ? /Per GET bestätigt/ : /Confirmed by GET/),
      ).toBeVisible();
      await expect(page.getByText("another team")).toHaveCount(0);
      await page.getByRole("button", { name: /Standby/ }).click();
      await expect(
        page.getByText(
          de
            ? "Kein bestätigter Drift in dieser Ansicht."
            : "No confirmed Drift in this view.",
        ),
      ).toBeVisible();
      await page.reload();
      await expect(field).toBeVisible();
      const accepted = page.waitForResponse((response) =>
        response.url().endsWith("/api/deployments/drift/adopt"),
      );
      await field.getByRole("button", { name: /Adopt/ }).click();
      expect((await accepted).status()).toBe(201);
      const review = page.getByRole("dialog");
      await expect(review).toBeVisible();
      await expect(review).toContainText("Allow application traffic");
    },
  );
}

test("confirms one drifted resource and follows its Overwrite to the Deployment history", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Test Rule editor" }).click();
  await page
    .getByRole("navigation", { name: "Primary navigation" })
    .locator('a[href="#/deployments"]')
    .click();
  await page.getByRole("link", { name: "Drift (1)" }).click();
  const report = await page.request.get("/api/deployments/drift");
  expect(report.ok()).toBe(true);
  expect(await report.json()).toMatchObject({
    resources: expect.arrayContaining([
      expect.objectContaining({
        resourceId: expect.stringMatching(/\/networksecuritygroups\/app-nsg$/),
        flowPreview: expect.arrayContaining([
          expect.objectContaining({
            opens: true,
            flow: expect.stringMatching(/inbound .* → 10\.67\.0\./),
          }),
        ]),
      }),
    ]),
  });
  page.once("dialog", async (dialog) => {
    expect(dialog.message()).toContain("/networksecuritygroups/app-nsg");
    expect(dialog.message()).toContain("securityRules/");
    expect(dialog.message()).toContain("Opens · inbound");
    await dialog.accept();
  });
  const queued = page.waitForResponse((response) =>
    response.url().endsWith("/api/deployments/drift/overwrite"),
  );
  await page.getByRole("button", { name: "Overwrite", exact: true }).click();
  expect((await queued).status()).toBe(202);
  await expect(page.getByText("No confirmed Drift in this view.")).toBeVisible({
    timeout: 20000,
  });
  await page.getByRole("link", { name: /^Deployments \(/ }).click();
  const history = page
    .getByRole("row")
    .filter({ hasText: "West" })
    .filter({ hasText: "Overwrite" });
  await expect(history).toBeVisible();
  await history.getByRole("button").click();
  await expect(
    page
      .locator("li")
      .filter({ hasText: "Overwrite" })
      .filter({ hasText: "app-nsg" })
      .last(),
  ).toContainText("Confirmed");
});
