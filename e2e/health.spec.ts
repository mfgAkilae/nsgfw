import { expect, test } from "@playwright/test";

const baseURL =
  "http://127.0.0.1:" + (process.env.HEALTH_FIXTURE_PORT ?? "18116");
test.use({ baseURL });

test("Instance admin reads Health and grouped actions in English and German", async ({
  page,
}) => {
  await page.goto("/auth/login");
  await page.getByRole("link", { name: "Test administrator" }).click();
  await page.goto("/#/admin");
  await page.getByRole("link", { name: "Health", exact: true }).click();
  const strip = page.locator(".health-strip");
  await expect(strip).toContainText("Background jobs");
  await expect(strip).toContainText("Audit chain");
  await expect(strip).toContainText("Expires within 30 days");
  const action = "Microsoft.Network/networkSecurityGroups/write";
  const group = page
    .locator("section")
    .filter({
      has: page.getByRole("heading", {
        name: "Missing action: " + action,
        exact: true,
      }),
    })
    .last();
  await expect(group.getByRole("listitem")).toHaveCount(2);
  await expect(group).toContainText("App networks");
  await expect(group).toContainText(
    "Affected Zones: App subnet, Hidden peer, and Second subnet",
  );
  // After a failed read the state is unknown, but the known problems stay.
  const readiness = "**/api/health/readiness";
  await page.route(readiness, (route) => route.fulfill({ status: 503 }));
  const permissions = strip.locator("div", { hasText: "Azure permissions" });
  // A read that is still running since the page opened swallows the event.
  await expect(async () => {
    await page.evaluate(() => {
      window.dispatchEvent(new Event("visibilitychange"));
    });
    await expect(permissions).toContainText("Unavailable", { timeout: 500 });
  }).toPass();
  await expect(group.getByRole("listitem")).toHaveCount(2);
  await page.unroute(readiness);
  await page.reload();
  await page.getByRole("button", { name: "Deutsch" }).click();
  await expect(
    page.getByRole("heading", { name: "Zustand", exact: true }),
  ).toBeVisible();
  await expect(strip).toContainText("Hintergrundjobs");
  await expect(strip).toContainText("Läuft innerhalb von 30 Tagen ab");
  await expect(
    page.getByRole("heading", { name: "Fehlende Action: " + action }),
  ).toHaveCount(1);
  await expect(
    page.getByText(
      "Betroffene Zones: App subnet, Hidden peer und Second subnet",
    ),
  ).toHaveCount(2);
});

test("scoped viewer sees two committed Zones and no hidden peer in the same subscription", async ({
  page,
}) => {
  await page.goto("/auth/login");
  await page.getByRole("link", { name: "Scoped viewer" }).click();
  await page.goto("/#/admin/health");
  await expect(
    page.getByText("Affected Zones: App subnet and Second subnet"),
  ).toHaveCount(2);
  await expect(page.getByText(/Hidden peer/)).toHaveCount(0);
  await expect(page.locator(".health-strip")).not.toContainText(
    "Sign-in certificate",
  );
  await page.getByRole("button", { name: "Deutsch" }).click();
  await expect(
    page.getByText("Betroffene Zones: App subnet und Second subnet"),
  ).toHaveCount(2);
  const report = await page.request.get("/api/health/readiness");
  expect(report.status()).toBe(200);
  const { problems, ...instanceDetails } = (await report.json()) as {
    problems: { zones: { id: string; name: string }[] }[];
  };
  expect(instanceDetails).toEqual({});
  expect(problems[0]?.zones).toEqual([
    { id: "fixture-zone", name: "App subnet" },
    { id: "fixture-second", name: "Second subnet" },
  ]);
  expect(JSON.stringify(problems)).not.toMatch(/Hidden peer|fixture-hidden/);
});
