import { expect, test } from "@playwright/test";
import type { InstanceSettings } from "../packages/model/dist/index.js";
import type { RuleWorkspace } from "../apps/web/src/rule-api.js";
import { openDatabase, saveNetworkRead } from "../packages/db/dist/index.js";
import { onboardingFixture } from "./onboarding-fixture.js";

const baseURL =
  "http://127.0.0.1:" +
  (process.env.NSGFW_ACCESS_TEST_PORT ??
    process.env.IDENTITY_FIXTURE_PORT ??
    "18082");
test.use({ baseURL });

test("Instance settings change the warnings for the same saved Rule in the editor", async ({
  page,
}) => {
  await page.goto("/auth/login");
  await page.getByRole("link", { name: "Test Rule editor" }).click();
  const workspace = async () =>
    (await (await page.request.get("/api/rule-base")).json()) as RuleWorkspace;
  const fixture = (await workspace()).zones.find(
    (z) => z.id === "fixture-zone",
  );
  if (!fixture || !process.env.DATABASE_URL)
    throw new Error("Missing Rule editor fixture.");
  const db = openDatabase(process.env.DATABASE_URL);
  try {
    const env = await db
      .selectFrom("environment")
      .select("revision")
      .where("id", "=", fixture.environmentId)
      .executeTakeFirstOrThrow();
    await saveNetworkRead(
      db,
      fixture.environmentId,
      env.revision,
      onboardingFixture(),
    );
  } finally {
    await db.destroy();
  }
  // Add a Zone only to this author's draft. Its pinned subnet must contribute
  // to the Rule cost alongside the committed fixture Zone.
  await page.getByRole("link", { name: "Zones", exact: true }).click();
  await page.getByRole("button", { name: "Candidates", exact: true }).click();
  await page.getByRole("button", { name: "blue", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("checkbox").uncheck();
  await dialog.getByRole("button", { name: "Add Zone to Change set" }).click();
  await expect(dialog).toHaveCount(0);
  const view = await workspace();
  const service = {
    id: "management-https",
    kind: "service",
    name: "Management HTTPS",
    protocol: "tcp",
    ports: { from: 8443, to: 8443 },
  };
  const object = await page.request.put("/api/objects/services/" + service.id, {
    headers: { Origin: baseURL },
    data: { token: view.token, verb: "create", object: service },
  });
  expect(object.status()).toBe(200);
  await page.getByRole("link", { name: "Rules", exact: true }).click();
  await page.getByRole("button", { name: "New Rule", exact: true }).click();
  await dialog.getByLabel("Name", { exact: true }).fill("Remote management");
  await dialog.getByLabel("Action", { exact: true }).selectOption("allow");
  await dialog.getByLabel("Service", { exact: true }).selectOption(service.id);
  await dialog.getByRole("button", { name: "Save and check warnings" }).click();
  const details = page.getByRole("button", {
    name: "Rule details · Remote management",
    exact: true,
  });
  await expect(
    dialog.getByRole("region", { name: "Before you submit" }),
  ).toContainText("2 Managed NSGs");
  await expect(dialog).toContainText("No Rule warnings.");
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  const saved = await workspace();
  const settingsPath = "/api/instance/settings";
  const response = await page.request.get(settingsPath);
  expect(response.status()).toBe(200);
  const { settings } = (await response.json()) as {
    settings: InstanceSettings;
  };
  try {
    await page.goto("/#/admin/instance");
    await page.getByLabel(/Management ports/).fill("TCP/8443");
    await page.getByLabel("Threshold for very many Managed NSGs").fill("1");
    await page
      .getByRole("button", { name: "Save settings", exact: true })
      .click();
    await expect(page.getByRole("status")).toContainText("Settings saved");
    await page.goto("/#/rules");
    await details.click();
    await expect(dialog).toContainText(
      "Allows management traffic from the Internet on TCP 8443.",
    );
    await expect(dialog).toContainText(
      "Lands on 2 Managed NSGs, above the threshold of 1.",
    );
    expect((await workspace()).token).toBe(saved.token);
    await dialog.getByRole("button", { name: "Done", exact: true }).click();
    await page.getByRole("button", { name: "Deutsch", exact: true }).click();
    await page
      .getByRole("button", {
        name: "Rule-Details · Remote management",
        exact: true,
      })
      .click();
    await expect(
      dialog.getByRole("region", { name: "Vor dem Einreichen" }),
    ).toContainText(
      "Erlaubt Managementzugriffe aus dem Internet über TCP 8443.",
    );
    await expect(dialog).toContainText(
      "Betrifft 2 Managed NSGs und überschreitet die Schwelle von 1.",
    );
    await dialog.getByLabel("Action", { exact: true }).focus();
    await dialog.getByLabel("Action", { exact: true }).selectOption("deny");
    await dialog.getByLabel("Name", { exact: true }).focus();
    await expect(dialog).toContainText("Betrifft 2 Managed NSGs");
    await expect(dialog).not.toContainText("Managementzugriffe");
  } finally {
    const restored = await page.request.patch(settingsPath, {
      headers: { origin: baseURL },
      data: {
        managementPorts: settings.managementPorts,
        fanOutThreshold: settings.fanOutThreshold,
      },
    });
    expect(restored.status()).toBe(204);
  }
});
