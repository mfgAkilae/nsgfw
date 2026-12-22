import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { openDatabase, saveNetworkRead } from "../packages/db/dist/index.js";

const origin = "http://127.0.0.1:18082";
test.use({ baseURL: origin });

test("a network editor sees the observed subnets, their admission reasons and the last complete inventory", async ({
  page,
}) => {
  const sub = randomUUID();
  const name = "Inventory " + sub.slice(0, 8);
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Test Rule editor" }).click();
  await expect(page.getByRole("searchbox")).toBeVisible();
  const result = await page.request.post("/api/environments", {
    headers: { origin },
    data: {
      name,
      scope: { kind: "subscriptions", subscriptionIds: [sub] },
      deploymentMode: "ARM",
      nsgPattern: "nsg-{vnet}-{subnet}",
      resourceGroupPattern: "{vnetResourceGroup}",
    },
  });
  expect(result.status()).toBe(201);
  await page.getByRole("link", { name: "Zones", exact: true }).click();
  const environment = page.getByRole("region", { name, exact: true });
  await expect(environment).toContainText(
    "Waiting for the first network inventory.",
  );
  if (!process.env.DATABASE_URL)
    throw new Error("Missing inventory database fixture");
  const db = openDatabase(process.env.DATABASE_URL);
  try {
    const env = await db
      .selectFrom("environment")
      .select(["id", "revision"])
      .where("name", "=", name)
      .executeTakeFirstOrThrow();
    const vnetId =
      "/subscriptions/" +
      sub +
      "/resourcegroups/fixture/providers/microsoft.network/virtualnetworks/spoke";
    await saveNetworkRead(db, env.id, env.revision, {
      vnets: [
        {
          id: vnetId,
          name: "spoke",
          region: "eastus",
          addressSpaces: ["10.0.0.0/16"],
          peerings: [],
        },
      ],
      subnets: [
        {
          id: vnetId + "/subnets/gatewaysubnet",
          name: "GatewaySubnet",
          region: "eastus",
          vnetId,
          nsgId: null,
          prefixes: ["10.0.0.0/24"],
          privateEndpointNetworkPolicies: "Enabled",
          privateEndpointIps: [],
          reasons: [{ code: "reservedSubnet", evidence: "GatewaySubnet" }],
        },
      ],
      networkInterfaces: [],
      privateEndpoints: [],
      privateEndpointSubnetIds: [],
    });
    await page.reload();
    await page.getByRole("button", { name: "Candidates", exact: true }).click();
    await expect(
      environment.getByRole("row", { name: /GatewaySubnet/ }),
    ).toContainText("Not onboardable");
    await environment
      .getByRole("button", { name: "GatewaySubnet", exact: true })
      .click();
    await expect(page.getByRole("dialog")).toContainText(
      "Azure reserves this subnet for its infrastructure.",
    );
    // One failed poll keeps the page and its open dialog. A lost access clears
    // both, and the dialog opens again once the access is back.
    for (const status of [503, 403]) {
      let failed = false;
      await page.route("**/api/zones", async (route) => {
        if (failed) return route.fallback();
        failed = true;
        await route.fulfill({ status });
      });
      await page.evaluate(() =>
        window.dispatchEvent(new Event("visibilitychange")),
      );
      const failure = page.locator('[role="alert"]', { hasText: "Try again" });
      await expect(failure).toHaveCount(1);
      await expect(page.locator("dialog[open]")).toHaveCount(
        status === 503 ? 1 : 0,
      );
      await expect(page.locator(".zone-overview")).toHaveCount(
        status === 503 ? 1 : 0,
      );
      await page.evaluate(() =>
        window.dispatchEvent(new Event("visibilitychange")),
      );
      await expect(failure).toHaveCount(0);
      await expect(page.getByRole("dialog")).toContainText("GatewaySubnet");
    }
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await expect(page.locator("dialog")).toHaveCount(0);
    await saveNetworkRead(db, env.id, env.revision, null);
    await page.getByRole("button", { name: "Deutsch", exact: true }).click();
    await page.reload();
    await page.getByRole("button", { name: "Kandidaten", exact: true }).click();
    await expect(environment).toContainText(
      "Der letzte Inventory-Read ist unvollständig.",
    );
    await expect(
      environment.getByRole("row", { name: /GatewaySubnet/ }),
    ).toContainText("Onboarding ausgeschlossen");
  } finally {
    await db.destroy();
  }
});
