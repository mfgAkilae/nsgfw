import { expect, test } from "@playwright/test";

test.use({
  baseURL: "http://127.0.0.1:" + (process.env.LAYER_WARNINGS_PORT ?? "18104"),
});

test("shows only reachable NIC warnings, shows the AVNM bypass, and permits a normal Commit", async ({
  page,
}) => {
  await page.goto("/auth/login");
  await page.getByRole("link", { name: "Test Rule editor" }).click();
  await page.goto("/#/rules");
  await page.getByRole("button", { name: "New Rule", exact: true }).click();
  const editor = page.getByRole("dialog");
  await editor.getByLabel("Name", { exact: true }).fill("Allow ingress");
  await editor.getByLabel("Action", { exact: true }).selectOption("allow");
  await editor
    .getByLabel("Destination", { exact: true })
    .selectOption("fixture-zone");
  await editor.getByRole("button", { name: "Save and check warnings" }).click();
  await expect(editor).toContainText(
    "Medium App subnet (inbound): rule nic-block-alt-https",
  );
  await expect(editor).not.toContainText("nic-block-https");
  await editor.getByRole("button", { name: "Done", exact: true }).click();
  await page.getByRole("button", { name: "Deutsch", exact: true }).click();
  await page
    .getByRole("button", { name: "Rule-Details · Allow ingress", exact: true })
    .click();
  await expect(editor).toContainText(
    "Mittel App subnet (eingehend): Die Regel nic-block-alt-https",
  );
  await expect(editor).not.toContainText("nic-block-https");
  await editor.getByRole("button", { name: "Fertig", exact: true }).click();
  await page.getByRole("button", { name: "English", exact: true }).click();
  await page.getByRole("button", { name: "New Rule", exact: true }).click();

  await editor.getByLabel("Name", { exact: true }).fill("Deny egress");
  await editor.getByLabel("Action", { exact: true }).selectOption("deny");
  await editor
    .getByLabel("Source", { exact: true })
    .selectOption("fixture-zone");
  await editor.getByRole("button", { name: "Save and check warnings" }).click();
  await expect(editor).toContainText(
    "High App subnet (outbound): AVNM rule always-allow-egress can bypass",
  );
  await editor.getByRole("button", { name: "Done", exact: true }).click();

  await page.getByRole("button", { name: "Deutsch", exact: true }).click();
  await page
    .getByRole("button", { name: "Rule-Details · Deny egress", exact: true })
    .click();
  await expect(editor).toContainText(
    "Hoch App subnet (ausgehend): Die AVNM-Regel always-allow-egress kann diese Sperre",
  );
  await editor.getByRole("button", { name: "Fertig", exact: true }).click();
  await page.getByRole("button", { name: "English", exact: true }).click();

  await page.getByRole("button", { name: "Commit", exact: true }).click();
  const commit = page.getByRole("dialog", { name: "Commit Change set" });
  await commit.getByLabel("Description").fill("Keep subnet deny despite AVNM");
  await commit
    .getByRole("button", { name: "Create Version", exact: true })
    .click();
  await expect(page).toHaveURL(/#\/versions$/);
  await expect(
    page.getByRole("row").filter({ hasText: "Keep subnet deny despite AVNM" }),
  ).toContainText("V1");
});
