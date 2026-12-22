import { randomUUID } from "node:crypto";
import { test, expect, type Page } from "@playwright/test";

test.use({ baseURL: "http://127.0.0.1:18082" });

async function openEnvironmentsInEnglish(page: Page) {
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Environment administrator" }).click();
  await page.getByRole("link", { name: "Admin", exact: true }).click();
  await page.getByRole("link", { name: "Environments", exact: true }).click();
  await expect(page).toHaveURL(/#\/admin\/environments$/);
  const english = page.getByRole("button", { name: "English", exact: true });
  if (await english.isVisible()) await english.click();
}

test("an InstanceAdmin checks, saves and reopens an ARM Environment and sees an overlapping subscription refused", async ({
  page,
  context,
}) => {
  const externalRequests: string[] = [];
  await context.route(
    (url) => url.hostname !== "127.0.0.1",
    async (route) => {
      externalRequests.push(route.request().url());
      await route.abort();
    },
  );
  const id = randomUUID(),
    name = "Private networks " + id.slice(0, 8);
  await openEnvironmentsInEnglish(page);
  await page.getByRole("button", { name: "Add Environment" }).click();
  await page.getByLabel("Environment name").fill(name);
  await page.getByLabel("Subscription IDs").fill(id);
  await page.getByRole("button", { name: "Check Azure access" }).click();
  await expect(
    page
      .getByRole("region", { name: "Azure access check" })
      .getByText("nsgfw Writer", { exact: true }),
  ).toBeVisible();
  await page.getByLabel("Managed NSG name pattern").fill("{zone}");
  await page.getByRole("button", { name: "Save Environment" }).click();
  await expect(page.getByRole("alert")).toContainText(
    "Managed NSG name pattern",
  );
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await page.getByRole("button", { name: "Check Azure access" }).click();
  await page.getByLabel("Managed NSG name pattern").fill("fw-{subnet}");
  await page.getByRole("button", { name: "Save Environment" }).click();
  await expect(page.locator("summary").filter({ hasText: name })).toBeVisible();
  await page.reload();
  await page.locator("summary").filter({ hasText: name }).click();
  const saved = page
    .locator("details")
    .filter({ has: page.locator("summary").filter({ hasText: name }) });
  await expect(saved.getByText("fw-{subnet}", { exact: true })).toBeVisible();
  await expect(saved.getByText("nsgfw Reader", { exact: true })).toBeVisible();
  const flush = saved.getByRole("checkbox", {
    name: "flushConnection",
    exact: true,
  });
  await expect(flush).not.toBeChecked();
  await flush.check();
  await saved.getByRole("button", { name: "Save settings" }).click();
  await expect(saved.getByRole("status")).toContainText("Settings saved");
  await page.reload();
  await page.locator("summary").filter({ hasText: name }).click();
  await expect(flush).toBeChecked();
  await page.getByRole("button", { name: "Deutsch" }).click();
  await page.getByRole("button", { name: "Environment hinzufügen" }).click();
  await page.getByLabel("Environment-Name").fill("Duplicate");
  await page.getByLabel("Subscription IDs").fill(id.toUpperCase());
  await page.getByRole("button", { name: "Azure Access prüfen" }).click();
  await expect(page.getByRole("alert")).toContainText(
    "Der Scope überschneidet sich mit einem anderen Environment.",
  );
  await page.getByRole("link", { name: "Rules", exact: true }).click();
  await expect(page.locator(".ag-overlay-no-rows-center")).toHaveText(
    "Noch keine Rules.",
  );
  expect(externalRequests).toEqual([]);
});

test("an operator saves and edits a Terraform Environment without repository auto-merge capability", async ({
  page,
}) => {
  const name = "Terraform " + randomUUID().slice(0, 8);
  await openEnvironmentsInEnglish(page);
  await page.getByRole("button", { name: "Add Environment" }).click();
  await page.getByLabel("Environment name").fill(name);
  await page.getByLabel("Subscription IDs").fill(randomUUID());
  await page.getByLabel("Deployment mode").selectOption("Terraform");
  await page.getByLabel("GitHub owner").fill("offline");
  await page
    .getByLabel("GitHub repository", { exact: true })
    .fill("deployment");
  await page.getByRole("button", { name: "Check Azure access" }).click();
  await expect(
    page.getByText(/Repository auto-merge is disabled/),
  ).toBeVisible();
  await expect(
    page.getByLabel("Merge pull requests automatically"),
  ).not.toBeChecked();
  await page.getByRole("button", { name: "Save Environment" }).click();
  const heading = page.locator("summary").filter({ hasText: name });
  await heading.click();
  const saved = page.locator("details").filter({ has: heading });
  await saved.getByLabel("Merge pull requests automatically").check();
  await saved.getByLabel("Apply timeout in minutes").fill("95");
  await saved.getByRole("button", { name: "Save settings" }).click();
  await expect(saved.getByRole("status")).toContainText("Settings saved");
  await page.reload();
  await heading.click();
  await expect(
    saved.getByLabel("Merge pull requests automatically"),
  ).toBeChecked();
  await expect(saved.getByLabel("Apply timeout in minutes")).toHaveValue("95");

  const settings = "**/api/environments/*/settings";
  const change = saved.getByRole("button", { name: "Save settings" });
  await saved.getByLabel("Drift poll interval (minutes)").fill("9");
  const sent = page.waitForRequest(settings);
  await change.click();
  expect((await sent).postDataJSON()).toEqual({ driftPollMinutes: 9 });
  await expect(saved.getByRole("status")).toContainText("Settings saved");
  await page.route(settings, (route) => route.fulfill({ status: 409 }));
  await saved.getByLabel("Apply timeout in minutes").fill("96");
  await change.click();
  await expect(saved.getByRole("alert")).toContainText(
    "The repository settings cannot change now.",
  );
});
