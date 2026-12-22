import { test, expect, type Route } from "@playwright/test";
import type { RuleWorkspace } from "../apps/web/src/rule-api.js";
test.use({ baseURL: "http://127.0.0.1:18082" });
for (const de of [false, true])
  test(
    "Object library and Rule picker " + (de ? "DE" : "EN"),
    async ({ page }) => {
      await page.goto("/");
      await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
      await page.getByRole("link", { name: "Test Rule editor" }).click();
      if (de)
        await page
          .getByRole("complementary")
          .getByRole("button", { name: "Deutsch" })
          .click();
      await page.getByRole("link", { name: "Objects", exact: true }).click();
      const create = de ? "Neues Object" : "New Object",
        address = de ? "2001:db8::8" : "10.0.0.8",
        save = de ? "Object speichern" : "Save Object",
        remove = de ? "Object entfernen" : "Remove Object";
      await page.getByRole("button", { name: create }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByLabel("Name", { exact: true }).fill("Resolver");
      await dialog
        .getByLabel(de ? "IP-Adresse" : "IP address", { exact: true })
        .fill(address);
      await dialog.getByRole("button", { name: save }).click();
      await expect(
        page.getByRole("button", { name: "Resolver" }),
      ).toBeVisible();
      await page.getByRole("link", { name: "Rules", exact: true }).click();
      await page
        .getByRole("button", { name: de ? "Neue Rule" : "New Rule" })
        .click();
      await dialog.getByLabel("Name", { exact: true }).fill("DNS");
      const source = dialog.getByLabel("Source", { exact: true });
      // Enter in the Object search must not add the unfinished Rule.
      const objectSearch = dialog.getByRole("searchbox").first();
      await objectSearch.fill("Resolver");
      await objectSearch.press("Enter");
      await objectSearch.fill("");
      await source.selectOption({ label: "Resolver" });
      await dialog.getByRole("button", { name: "Resolver" }).click();
      const objectPanel = page.getByRole("dialog", {
        name: de ? "Object bearbeiten" : "Edit Object",
      });
      await objectPanel
        .getByLabel("Name", { exact: true })
        .fill("Core resolver");
      await objectPanel.getByRole("button", { name: save }).click();
      await expect(source.locator("option:checked")).toHaveText(
        "Core resolver",
      );
      const destination = dialog.getByLabel("Destination", { exact: true });
      await destination.selectOption({ label: "App subnet" });
      await dialog
        .getByLabel(de ? "Azure Service Tags" : "Azure service tags", {
          exact: true,
        })
        .nth(1)
        .selectOption("Storage.EastUS");
      await page
        .getByRole("dialog", { name: create })
        .getByRole("button", { name: save })
        .click();
      await expect(destination.locator("option:checked")).toHaveText([
        "Storage.EastUS",
        "App subnet",
      ]);
      await dialog
        .getByRole("button", { name: de ? "Rule hinzufügen" : "Add Rule" })
        .click();
      await expect(page.getByRole("gridcell", { name: /^DNS/ })).toBeVisible();
      await page
        .getByRole("button", { name: de ? "Neue Rule" : "New Rule" })
        .click();
      await dialog.getByLabel("Name", { exact: true }).fill("Archive");
      await dialog
        .getByRole("button", { name: de ? "Rule hinzufügen" : "Add Rule" })
        .click();
      await page
        .getByRole("columnheader", { name: "Name", exact: true })
        .click();
      await page
        .getByRole("searchbox", {
          name: de ? "Rules durchsuchen" : "Search Rules",
        })
        .fill("DNS");
      const row = page
        .locator(".ag-row")
        .filter({ has: page.getByRole("gridcell", { name: /^DNS/ }) });
      const destinationCell = row.locator('[col-id="destination"]');
      await destinationCell.click();
      await destinationCell.press("F2");
      const inline = page.locator(".grid-picker");
      await inline.getByRole("searchbox").fill(address);
      const choices = inline.getByRole("listbox", { name: "Destination" });
      await choices.selectOption({ label: "Core resolver" });
      await inline.getByRole("button", { name: "Core resolver" }).click();
      await objectPanel
        .getByLabel("Name", { exact: true })
        .fill("Updated resolver");
      await objectPanel.getByRole("button", { name: save }).click();
      await expect(choices.locator("option:checked")).toHaveText(
        "Updated resolver",
      );
      await choices.press("Enter");
      await expect(row.locator('[col-id="destination"]')).toHaveText(
        "Updated resolver",
      );
      await page.reload();
      await expect(row.locator('[col-id="destination"]')).toHaveText(
        "Updated resolver",
      );
      await expect(
        page
          .locator(".ag-row")
          .filter({ has: page.getByRole("gridcell", { name: /^Archive/ }) })
          .locator('[col-id="destination"]'),
      ).toHaveText("any");
      await page.getByRole("link", { name: "Objects", exact: true }).click();
      await page.getByRole("button", { name: "Updated resolver" }).click();
      await dialog.getByRole("button", { name: remove }).click();
      await expect(dialog.getByRole("alert")).toContainText("DNS");
    },
  );

test("an Object created in the Rule editor stays listed after the next Rule write", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Test Rule editor" }).click();
  await page.getByRole("button", { name: "New Rule" }).click();
  const dialog = page.getByRole("dialog");
  const name = dialog.getByLabel("Name", { exact: true });
  await name.fill("Resolver access");
  await dialog.getByRole("button", { name: "Add Rule" }).click();
  await expect(dialog).toHaveCount(0);
  await page
    .getByRole("button", { name: "Rule details · Resolver access" })
    .click();
  await dialog.getByRole("button", { name: "New Object" }).first().click();
  const objectPanel = page.getByRole("dialog", { name: "New Object" });
  await objectPanel.getByLabel("Name", { exact: true }).fill("Fresh resolver");
  await objectPanel.getByLabel("IP address", { exact: true }).fill("10.0.0.9");
  await objectPanel.getByRole("button", { name: "Save Object" }).click();
  await expect(objectPanel).toHaveCount(0);
  const source = dialog.getByLabel("Source", { exact: true });
  await expect(source.locator("option:checked")).toHaveText("Fresh resolver");
  // Blurring the name writes the Rule; an Editor with Instance scope gets
  // only the written rows back and keeps the rest of its workspace.
  const [written] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === "PUT" &&
        new URL(response.url()).pathname.startsWith("/api/rules/"),
    ),
    name.fill("Resolver access revised").then(() => name.blur()),
  ]);
  expect(written.status()).toBe(200);
  expect(written.headers()["preference-applied"]).toBe("return=minimal");
  await expect(
    page.locator(".ag-row", { hasText: "Resolver access revised" }),
  ).toHaveCount(1);
  await expect(source.locator("option:checked")).toHaveText("Fresh resolver");
  await expect(
    source.locator("option", { hasText: "Fresh resolver" }),
  ).toHaveCount(1);
});

test("changing between IP and CIDR preserves the visible VNet binding in the saved draft", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Test Rule editor" }).click();
  await page
    .getByRole("complementary")
    .getByRole("button", { name: "Deutsch" })
    .click();
  await page.getByRole("link", { name: "Objects", exact: true }).click();
  await page.getByRole("button", { name: "Neues Object" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name", { exact: true }).fill("Bound address");
  const binding = dialog.getByRole("textbox", { name: /VNet/ });
  await binding.fill("spoke-1\nspoke-2");
  const kind = dialog.getByRole("combobox", { name: "Object-Typ" });
  for (const type of ["cidr", "ip", "cidr"]) {
    await kind.selectOption(type);
    await expect(binding).toHaveValue("spoke-1\nspoke-2");
  }
  const prefix = dialog.getByLabel("CIDR-Präfix", { exact: true });
  await prefix.fill("2001:db8:1::7/64");
  await dialog.getByRole("button", { name: "Object speichern" }).click();
  await expect(dialog.getByRole("alert")).toContainText("prefix");
  await prefix.fill("2001:db8:1::/64");
  await dialog.getByRole("button", { name: "Object speichern" }).click();
  await expect(dialog).toHaveCount(0);
  const response = await page.request.get("/api/rule-base");
  expect(response.ok()).toBe(true);
  const saved = (await response.json()) as RuleWorkspace;
  expect(
    saved.objects.find((object) => object.name === "Bound address"),
  ).toMatchObject({
    kind: "cidr",
    prefix: "2001:db8:1::/64",
    vnetBinding: ["spoke-1", "spoke-2"],
  });
});

test("Object editor switches automatic adoption of ASG member changes", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Test Rule editor" }).click();
  await page.getByRole("link", { name: "Objects", exact: true }).click();
  await page.getByRole("button", { name: "New Object" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name", { exact: true }).fill("Batch hosts");
  await dialog
    .getByRole("combobox", { name: "Object type" })
    .selectOption("managedAsg");
  // Enter in the workload search must not save the unfinished Object.
  await dialog.getByRole("searchbox").press("Enter");
  const toggle = dialog.getByRole("checkbox", {
    name: "Adopt member changes automatically",
  });
  await expect(toggle).not.toBeChecked();
  await toggle.check();
  await dialog.getByRole("button", { name: "Save Object" }).click();
  await expect(dialog).toHaveCount(0);
  const response = await page.request.get("/api/rule-base");
  expect(response.ok()).toBe(true);
  const saved = (await response.json()) as RuleWorkspace;
  expect(
    saved.objects.find((object) => object.name === "Batch hosts"),
  ).toMatchObject({ kind: "managedAsg", adoptMemberChanges: true });
  await page.getByRole("button", { name: "Batch hosts" }).click();
  await expect(
    dialog.getByRole("checkbox", {
      name: "Adopt member changes automatically",
    }),
  ).toBeChecked();
});

test("an Object save recovers from a workspace that another write changed", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Test Rule editor" }).click();
  const readObjects = async () =>
    (await (await page.request.get("/api/rule-base")).json()) as RuleWorkspace;
  // Another tab of the same person writes an Object with the current token.
  const writeElsewhere = async (
    id: string,
    verb: string,
    address: string,
    name = "Shared host",
  ) => {
    const { token } = await readObjects();
    const response = await page.request.put("/api/objects/addresses/" + id, {
      headers: { origin: new URL(page.url()).origin },
      data: {
        token,
        verb,
        object: { kind: "ip", id, name, address },
      },
    });
    expect(response.status(), await response.text()).toBe(200);
  };
  await writeElsewhere("shared-host", "create", "10.0.0.20");
  await page.getByRole("link", { name: "Objects", exact: true }).click();
  const shared = page.getByRole("button", { name: "Shared host" });
  await expect(shared).toBeVisible();
  const dialog = page.getByRole("dialog");
  const name = dialog.getByLabel("Name", { exact: true });
  const address = dialog.getByLabel("IP address", { exact: true });
  const save = dialog.getByRole("button", { name: "Save Object" });
  const reload = dialog.getByRole("button", { name: "Reload workspace" });

  await page.getByRole("button", { name: "New Object" }).click();
  await name.fill("Typed host");
  await address.fill("10.0.0.21");
  await writeElsewhere("shared-host", "edit", "10.0.0.22");
  await save.click();
  await expect(dialog.getByRole("alert")).toContainText(
    "Your workspace has changed.",
  );
  await reload.click();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(name).toHaveValue("Typed host");
  await save.click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Typed host" })).toBeVisible();

  // A reload must not turn a save into an overwrite of the other edit.
  await shared.click();
  await expect(address).toHaveValue("10.0.0.22");
  await address.fill("10.0.0.23");
  await writeElsewhere("shared-host", "edit", "10.0.0.24");
  await save.click();
  await reload.click();
  await expect(dialog.getByRole("alert")).toContainText(
    "This Object was changed or removed",
  );
  await expect(address).toHaveValue("10.0.0.23");
  await save.click();
  await expect(reload).toBeVisible();
  expect(
    (await readObjects()).objects.find((object) => object.id === "shared-host"),
  ).toMatchObject({ address: "10.0.0.24" });
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await shared.click();
  await expect(address).toHaveValue("10.0.0.24");
  await address.fill("10.0.0.25");
  await save.click();
  await expect(dialog).toHaveCount(0);
  expect(
    (await readObjects()).objects.find((object) => object.id === "shared-host"),
  ).toMatchObject({ address: "10.0.0.25" });

  // The answer of a save orders the keys of the Object unlike a read does.
  await shared.click();
  await address.fill("10.0.0.26");
  await writeElsewhere("other-host", "create", "10.0.0.30", "Other host");
  await save.click();
  await reload.click();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(address).toHaveValue("10.0.0.26");
  await save.click();
  await expect(dialog).toHaveCount(0);
  expect(
    (await readObjects()).objects.find((object) => object.id === "shared-host"),
  ).toMatchObject({ address: "10.0.0.26" });
});

test("a save against an open Rebase conflict names the conflict instead of a reload", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Test Rule editor" }).click();
  const dialog = page.getByRole("dialog");
  await page.getByRole("button", { name: "New Rule" }).click();
  await dialog.getByLabel("Name", { exact: true }).fill("Contested Rule");
  await dialog.getByRole("button", { name: "Add Rule" }).click();
  await expect(dialog).toHaveCount(0);

  const refuse = (route: Route) =>
    route.request().method() === "GET"
      ? route.fallback()
      : route.fulfill({ status: 409, json: { reason: "unresolvedConflicts" } });
  await page.route("**/api/rules/**", refuse);
  await page.route("**/api/objects/**", refuse);
  const conflict = "Resolve the Rebase conflict in the Change set";

  // In the Rule editor the typed text stays and the editor stays usable.
  await page
    .getByRole("button", { name: "Rule details · Contested Rule" })
    .click();
  const name = dialog.getByLabel("Name", { exact: true });
  await name.fill("Contested Rule revised");
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(dialog.getByRole("alert")).toContainText(conflict);
  await expect(name).toHaveValue("Contested Rule revised");
  await expect(name).toBeEnabled();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(dialog).toHaveCount(0);

  // In the table the Rules stay on screen beside the message.
  const row = page.locator(".ag-row", { hasText: "Contested Rule" });
  await row.locator('[col-id="name"]').dblclick();
  const cell = page.getByRole("grid").getByRole("textbox");
  await cell.fill("Contested again");
  await cell.press("Enter");
  await expect(page.locator("main").getByRole("alert")).toContainText(conflict);
  await expect(page.getByRole("grid")).toBeVisible();

  await page.getByRole("link", { name: "Objects", exact: true }).click();
  await page.getByRole("button", { name: "New Object" }).click();
  await name.fill("Contested host");
  await dialog.getByLabel("IP address", { exact: true }).fill("10.0.0.40");
  await dialog.getByRole("button", { name: "Save Object" }).click();
  await expect(dialog.getByRole("alert")).toContainText(conflict);
  await expect(
    dialog.getByRole("button", { name: "Reload workspace" }),
  ).toHaveCount(0);
  await expect(name).toHaveValue("Contested host");
});

test("the Object library removes its rows after withdrawn access until a read succeeds", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Test Rule editor" }).click();
  await page.getByRole("link", { name: "Objects", exact: true }).click();
  const zone = page.getByRole("cell", { name: "App subnet", exact: true });
  await expect(zone).toBeVisible();
  let status = 503;
  const read = "**/api/rule-base";
  await page.route(read, (route) => route.fulfill({ status }));
  await page.getByRole("button", { name: "New Object" }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Cancel" })
    .click();
  const failure = page.locator("main").getByRole("alert");
  await expect(failure).toContainText("Could not load the Rule workspace.");
  await expect(zone).toBeVisible();

  status = 403;
  const retry = failure.getByRole("button");
  await Promise.all([page.waitForRequest("**/api/session"), retry.click()]);
  await expect(zone).toHaveCount(0);
  await expect(failure).toContainText("Could not load the Rule workspace.");
  status = 503;
  await Promise.all([
    page.waitForResponse((response) => response.url().endsWith("/rule-base")),
    retry.click(),
  ]);
  await expect(zone).toHaveCount(0);
  await page.unroute(read);
  await retry.click();
  await expect(zone).toBeVisible();
  await expect(failure).toHaveCount(0);
});
