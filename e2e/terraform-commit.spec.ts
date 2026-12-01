import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

test.use({
  baseURL: "http://127.0.0.1:" + (process.env.TERRAFORM_COMMIT_PORT ?? "18140"),
});

test("asks to confirm the hand edit and the Drift of a touched Terraform root module before the Commit", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Test Rule editor" }).click();
  await page.goto("/#/admin/instance");
  await page.getByLabel("Instance Approval level").selectOption("none");
  await page.getByRole("button", { name: "Save Approval level" }).click();
  await expect(
    page.getByText("Approval level saved.", { exact: true }),
  ).toBeVisible();
  await page.goto("/#/rules");
  await page.getByRole("button", { name: "New Rule" }).click();
  const editor = page.getByRole("dialog");
  await editor.getByLabel("Name", { exact: true }).fill("Allow outbound web");
  await editor.getByLabel("Action", { exact: true }).selectOption("allow");
  await editor
    .getByLabel("Source", { exact: true })
    .selectOption("fixture-zone");
  await editor
    .getByLabel("Destination", { exact: true })
    .selectOption("builtin:any-address");
  await editor.getByRole("button", { name: "Add Rule" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // The fixture Environment is ARM; the browser sees a Terraform root module.
  const root = {
    environmentId: randomUUID(),
    environmentName: "Production",
    root: ".",
    path: "nsgfw.contract.json",
    reviewed: "a".repeat(64),
    handEdit: true,
    drift: 2,
    open: true,
  };
  await page.route("**/previews/*/terraform", (route) =>
    route.fulfill({ json: [root] }),
  );
  const commits: unknown[] = [];
  await page.route("**/api/versions", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    commits.push(route.request().postDataJSON());
    // The first Commit meets findings that changed since the dialog read them.
    if (commits.length === 1)
      return route.fulfill({
        status: 409,
        json: { reason: "terraformConfirmationRequired" },
      });
    return route.continue();
  });

  await page.getByRole("button", { name: "Commit", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Commit Change set" });
  const terraform = dialog.getByRole("region", { name: "Terraform" });
  await expect(terraform).toContainText(
    "Production: each step of the write order is a pull request.",
  );
  await expect(terraform).toContainText(
    "The next pull request restores the hand-edited Data contract file nsgfw.contract.json.",
  );
  await expect(terraform).toContainText(
    "The apply overwrites the Drift on 2 resources in the root module of nsgfw.contract.json.",
  );
  const publish = dialog.getByRole("button", { name: "Create Version" });
  await dialog.getByLabel("Description").fill("Open outbound web");
  await expect(publish).toBeDisabled();
  const confirm = dialog.getByLabel(
    "I confirm this for nsgfw.contract.json in Production.",
  );
  await confirm.check();
  await expect(publish).toBeEnabled();
  await publish.click();
  await expect(dialog.getByRole("alert")).toHaveText(
    "The hand edits or Drift in a touched Terraform root module changed. Review them and confirm again.",
  );
  await expect(confirm).not.toBeChecked();
  await expect(publish).toBeDisabled();
  await confirm.check();
  await publish.click();
  await expect(page).toHaveURL(/#\/versions$/);
  const confirmation = [
    { environmentId: root.environmentId, root: ".", reviewed: root.reviewed },
  ];
  expect(commits).toEqual([
    expect.objectContaining({ terraformConfirmations: confirmation }),
    expect.objectContaining({ terraformConfirmations: confirmation }),
  ]);
});

test("offers no confirmation for Drift in Zones where the committer is not an editor", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Test Rule editor" }).click();
  await page.goto("/#/admin/instance");
  // The previous test of this file may have set it already.
  const level = page.getByLabel("Instance Approval level");
  await expect(level).toBeEnabled();
  if ((await level.inputValue()) !== "none") {
    await level.selectOption("none");
    await page.getByRole("button", { name: "Save Approval level" }).click();
    await expect(
      page.getByText("Approval level saved.", { exact: true }),
    ).toBeVisible();
  }
  await page.goto("/#/rules");
  await page.getByRole("button", { name: "New Rule" }).click();
  const editor = page.getByRole("dialog");
  await editor.getByLabel("Name", { exact: true }).fill("Allow outbound mail");
  await editor.getByLabel("Action", { exact: true }).selectOption("allow");
  await editor
    .getByLabel("Source", { exact: true })
    .selectOption("fixture-zone");
  await editor
    .getByLabel("Destination", { exact: true })
    .selectOption("builtin:any-address");
  await editor.getByRole("button", { name: "Add Rule" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await page.route("**/previews/*/terraform", (route) =>
    route.fulfill({
      json: [
        {
          environmentId: randomUUID(),
          environmentName: "Production",
          root: ".",
          path: "nsgfw.contract.json",
          reviewed: "b".repeat(64),
          handEdit: false,
          drift: 1,
          open: true,
          confirmationForbidden: true,
        },
      ],
    }),
  );

  await page.getByRole("button", { name: "Commit", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Commit Change set" });
  const terraform = dialog.getByRole("region", { name: "Terraform" });
  await expect(terraform).toContainText(
    "The apply overwrites Drift in Zones where you are not an editor. An editor of the Zones with this Drift must confirm it in their Commit, or overwrite it first.",
  );
  await expect(
    dialog.getByLabel("I confirm this for nsgfw.contract.json in Production."),
  ).toHaveCount(0);
  await dialog.getByLabel("Description").fill("Open outbound mail");
  await expect(
    dialog.getByRole("button", { name: "Create Version" }),
  ).toBeDisabled();
});
