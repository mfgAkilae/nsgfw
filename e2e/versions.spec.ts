import { test, expect, type Page } from "@playwright/test";
import type { RuleWorkspace } from "../apps/web/src/rule-api.js";
import { readFile } from "node:fs/promises";

test.use({
  baseURL: "http://127.0.0.1:" + (process.env.VERSIONS_PORT ?? "18084"),
});
test("publishes a described Change set, reopens its Version and compares the stored Rule", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Test Rule editor" }).click();
  await page.goto("/#/admin/instance");
  const level = page.getByLabel("Instance Approval level");
  await expect(level).toHaveValue("four-eyes");
  await level.selectOption("none");
  await page.getByRole("button", { name: "Save Approval level" }).click();
  await expect(
    page.getByText("Approval level saved.", { exact: true }),
  ).toBeVisible();
  await page
    .getByRole("link", { name: "Manage Tool paths", exact: true })
    .click();
  await expect(
    page.getByText("192.0.2.4 → 198.51.100.53 · UDP/53"),
  ).toBeVisible();
  await page.getByRole("button", { name: "Add Tool path" }).click();
  for (const [side, address] of [
    ["Source", "10.0.0.0/24"],
    ["Destination", "10.0.0.7"],
  ] as const) {
    const endpoint = page.getByRole("group", { name: side, exact: true });
    await endpoint.getByLabel("IP address").fill(address);
    await endpoint
      .getByLabel("Managed NSG ID")
      .fill(
        "/subscriptions/aaa00000-0000-4000-8000-000000000002/resourceGroups/net/providers/Microsoft.Network/networkSecurityGroups/app-nsg",
      );
  }
  await page.getByRole("button", { name: "Save Tool paths" }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "Tool paths saved." }),
  ).toBeVisible();
  await page.reload();
  await expect(
    page
      .getByRole("group", { name: "Source", exact: true })
      .getByLabel("IP address"),
  ).toHaveValue("10.0.0.0/24");
  await page.goto("/#/rules");
  await page.getByRole("button", { name: "New Rule" }).click();
  const editor = page.getByRole("dialog");
  await editor.getByLabel("Name", { exact: true }).fill("Deny public traffic");
  await editor.getByLabel("Action", { exact: true }).selectOption("deny");
  await editor
    .getByLabel("Source", { exact: true })
    .selectOption("fixture-zone");
  await editor
    .getByLabel("Destination", { exact: true })
    .selectOption("builtin:any-address");
  await editor.getByRole("button", { name: "Add Rule" }).click();
  for (const [name, warning] of [
    [
      "Current Change set",
      "This Commit closes a Tool path. Review the flows and confirm with a reason.",
    ],
    [
      "Aktuelles Change set",
      "Dieser Commit schließt einen Tool Path. Die Flows prüfen und die Schließung mit Begründung bestätigen.",
    ],
  ] as const) {
    if (name === "Aktuelles Change set")
      await page.getByRole("button", { name: "Deutsch" }).click();
    const bar = page.getByRole("complementary", { name });
    await expect(bar.getByRole("alert")).toBeVisible();
    await expect(bar.getByRole("alert")).toHaveText(warning);
    await expect(
      bar.getByRole("button", { name: "Commit", exact: true }),
    ).toHaveAccessibleDescription(warning);
    await expect(page.getByRole("dialog")).toHaveCount(0);
  }
  await page.getByRole("button", { name: "English" }).click();
  await page.getByRole("button", { name: "Commit", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Commit Change set" });
  const publish = dialog.getByRole("button", { name: "Create Version" });
  await expect(publish).toBeDisabled();
  await dialog.getByLabel("Description").fill("Close outbound public access");
  await dialog.getByLabel("Ticket reference (optional)").fill("NET-64");
  await expect(dialog.getByText(/Closes \(allow → deny\)/)).toBeVisible();
  await expect(publish).toBeDisabled();
  await dialog.getByLabel("I confirm the listed Tool path closures.").check();
  await expect(publish).toBeDisabled();
  await dialog
    .getByLabel("Reason for closing these Tool paths")
    .fill("DNS has moved to the replacement subnet.");
  await publish.click();
  await expect(page).toHaveURL(/#\/versions$/);
  const row = page
    .getByRole("row")
    .filter({ hasText: "Close outbound public access" });
  await expect(row).toContainText("Test administrator");
  await expect(row).toContainText("NET-64");
  await expect(row).toContainText("V1");
  const downloading = page.waitForEvent("download");
  await row
    .getByRole("link", { name: "Export V1 as JSON", exact: true })
    .click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe("nsgfw-v1.json");
  expect(
    JSON.parse(await readFile(await download.path(), "utf8")),
  ).toMatchObject({
    format: 1,
    version: 1,
    commit: { ticket: "NET-64" },
    rules: [expect.objectContaining({ name: "Deny public traffic" })],
  });
  await page.reload();
  const changed = page.locator(".version-history details").filter({
    has: page.locator("summary", { hasText: "rule · Deny public traffic" }),
  });
  await changed.locator("summary").click();
  await expect(changed).toContainText("Deny public traffic");
  await page.getByLabel("From Version").selectOption("1");
  await expect(
    page.getByText("These Versions have the same stored values."),
  ).toBeVisible();
  await page.getByRole("button", { name: "Deutsch" }).click();
  await expect(
    row.getByRole("link", { name: "V1 als JSON exportieren" }),
  ).toBeVisible();
  await expect(
    page.getByText("Beide Versions enthalten dieselben gespeicherten Werte."),
  ).toBeVisible();
  await page.getByLabel("Von Version").selectOption("0");
  await expect(
    page
      .locator(".version-history details summary")
      .filter({ hasText: /rule · / })
      .first(),
  ).toBeVisible();
  await page.goto("/#/admin/tool-paths");
  await expect(
    page.getByRole("heading", { name: "Aus dem Deployment (read-only)" }),
  ).toBeVisible();
  await expect(page.getByLabel("IP-Adresse").first()).toHaveValue(
    "10.0.0.0/24",
  );
  await page.getByRole("button", { name: "Tool Path entfernen" }).click();
  await page.getByRole("button", { name: "Tool Paths speichern" }).click();
  await expect(page.getByText("Tool Paths gespeichert.")).toBeVisible();
  await expect(
    page.getByText("192.0.2.4 → 198.51.100.53 · UDP/53"),
  ).toBeVisible();
  await page.goto("/#/versions");

  await expect(
    page.getByRole("button", { name: "Revert für Commit V1" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "English" }).click();
  for (const [action, description] of [
    ["Revert Commit V1", "Undo public policy"],
    ["Restore to V1", "Restore public policy"],
  ] as const) {
    await page.getByRole("button", { name: action, exact: true }).click();
    const setup = page.getByRole("dialog", { name: action, exact: true });
    await setup.getByRole("button", { name: "Create Change set" }).click();
    const review = page.getByRole("dialog", { name: "Review", exact: true });
    await expect(review).toContainText(action);
    await expect(review).toContainText("Deny public traffic");
    await review.getByRole("button", { name: "Close Review" }).click();
    await page.getByRole("button", { name: "Commit", exact: true }).click();
    await dialog.getByLabel("Description").fill(description);
    await publish.click();
    await expect(
      page.getByRole("row").filter({ hasText: description }),
    ).toBeVisible();
  }
});

test("explains a refused Revert and a Zone outside the person's Scopes before any choice", async ({
  page,
}) => {
  await page.goto("/auth/login");
  await page.getByRole("link", { name: "Access administrator" }).click();
  const version = {
    setId: "aaa00000-0000-4000-8000-000000000009",
    at: "2026-12-01T00:00:00Z",
    actor: "Test administrator",
    ticket: "",
    engine: "1.0.0",
    emergency: false,
    deployments: [],
  };
  await page.route("**/api/versions", (route) =>
    route.fulfill({
      json: [2, 1].map((number) => ({
        ...version,
        number,
        description: "Commit " + String(number),
      })),
    }),
  );
  await page.goto("/#/versions");
  // English last: the choice stays with the person.
  for (const [language, action, create, message, zone] of [
    [
      "Deutsch",
      "Revert für Commit V1",
      "Change set erstellen",
      /außerhalb deiner Scopes ändern\. Ein Editor/,
      "Zone Payroll entfernen (Außerhalb deiner Scopes)",
    ],
    [
      "English",
      "Revert Commit V1",
      "Create Change set",
      /outside your Scopes\. An editor who can read all of them/,
      "Remove Zone Payroll (Outside your Scopes)",
    ],
  ] as const) {
    await page.getByRole("button", { name: language }).click();
    const open = async (status: number, json: object) => {
      await page.route("**/api/versions/1/revert", (route) =>
        route.fulfill({ status, json }),
      );
      await page.getByRole("button", { name: action, exact: true }).click();
      return page.getByRole("dialog", { name: action, exact: true });
    };
    const refused = await open(403, { reason: "hiddenContent" });
    await expect(refused.getByRole("alert")).toHaveText(message);
    await expect(refused.getByRole("button", { name: create })).toBeDisabled();
    await page.keyboard.press("Escape");
    const optional = await open(200, {
      head: 3,
      hasEdits: false,
      edits: 0,
      zones: [{ id: "payroll", name: "Payroll", verb: "delete" }],
    });
    await expect(optional.getByLabel(zone)).toBeDisabled();
    await expect(optional.getByRole("button", { name: create })).toBeDisabled();
    await page.keyboard.press("Escape");
    await page.unroute("**/api/versions/1/revert");
  }
});

test("resumes the selected Approval level after interactive sign-in and saves directly with the fresh Session", async ({
  page,
}) => {
  await page.goto("/auth/login");
  await page.getByRole("link", { name: "Access administrator" }).click();
  await page.goto("/#/admin/instance");
  const setting = page.getByLabel("Instance Approval level");
  await expect(setting).toBeEnabled();
  const original = await setting.inputValue();
  const next = original === "none" ? "approver" : "none";
  await setting.selectOption(next);
  const save = page.getByRole("button", { name: "Save Approval level" });
  await save.click();
  const dialog = page.getByRole("dialog", { name: "Confirm sign-in" });
  await expect(dialog).toContainText("Instance Approval level");
  const abandoned = page.waitForEvent("popup");
  await dialog
    .getByRole("button", { name: "Sign in with Microsoft", exact: true })
    .click();
  await (await abandoned).close();
  await expect(dialog).toHaveCount(0);
  await save.click();
  const opened = page.waitForEvent("popup");
  await dialog
    .getByRole("button", { name: "Sign in with Microsoft", exact: true })
    .click();
  const popup = await opened;
  await popup.getByRole("link", { name: "Access administrator" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(
    page.getByText("Approval level saved.", { exact: true }),
  ).toBeVisible();
  await page.reload();
  await expect(setting).toHaveValue(next);
  await setting.selectOption(original);
  await save.click();
  await expect(
    page.getByText("Approval level saved.", { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

for (const language of ["en", "de"] as const) {
  test(
    "two authors resolve a whole Rule conflict in " + language,
    async ({ browser, page, baseURL }) => {
      test.setTimeout(60000);
      if (!baseURL) throw new Error("Missing fixture origin");
      const other = await browser.newContext({ baseURL }),
        publisher = await other.newPage();
      const de = language === "de",
        origin = baseURL;
      const id = "conflict-" + language;
      async function signIn(p: Page) {
        await p.goto("/");
        await p.getByRole("link", { name: "Sign in with Microsoft" }).click();
        await p.getByRole("link", { name: "Test Rule editor" }).click();
      }
      async function write(verb: "create" | "edit", name: string) {
        const ws = (await (
          await publisher.request.get("/api/rule-base")
        ).json()) as RuleWorkspace;
        const result = await publisher.request.put("/api/rules/" + id, {
          headers: { origin },
          data: {
            token: ws.token,
            verb,
            rule: {
              id,
              name,
              action: "deny",
              enabled: true,
              source: ["fixture-zone"],
              destination: ["builtin:any-address"],
              service: ["builtin:any-service"],
              owner: { kind: "user", id: "owner" },
              comment: "",
              ticketReference: "",
            },
          },
        });
        expect(result.ok(), await result.text()).toBe(true);
      }
      async function publish(p: Page) {
        const summary = async () =>
          (await (
            await p.request.get("/api/change-sets/current/preview")
          ).json()) as {
            revision: number;
            token: string;
            setId: string;
            summary: { status: string } | null;
          };
        await expect
          .poll(async () => (await summary()).summary?.status, {
            timeout: 15000,
          })
          .toBe("ready");
        const { revision, token, setId } = await summary();
        const result = await p.request.post("/api/versions", {
          headers: { origin },
          data: { revision, token, setId, description: id },
        });
        expect(result.ok(), await result.text()).toBe(true);
        return (await result.json()) as { number: number };
      }
      try {
        await signIn(publisher);
        expect(
          (
            await publisher.request.put("/api/instance/approval", {
              headers: { origin },
              data: { level: "none" },
            })
          ).ok(),
        ).toBe(true);
        await write("create", id);
        await publish(publisher);
        await write("edit", "Published " + id);
        await signIn(page);
        if (de) await page.getByRole("button", { name: "Deutsch" }).click();
        await page
          .getByRole("button", {
            name: (de ? "Rule-Details · " : "Rule details · ") + id,
            exact: true,
          })
          .click();
        const editor = page.getByRole("dialog");
        await expect(
          editor.getByText(
            de
              ? "Ein anderes offenes Change set ändert diesen Eintrag."
              : "Another open Change set changes this item.",
          ),
        ).toBeVisible();
        await editor
          .getByLabel(de ? "Kommentar" : "Comment")
          .fill("Private " + id);
        await editor
          .getByRole("button", { name: de ? "Fertig" : "Done" })
          .click();
        await expect(editor).toHaveCount(0);
        const bar = page.locator(".draft-bar");
        await bar.getByRole("button", { name: "Commit", exact: true }).click();
        await expect(page.getByRole("dialog")).toBeVisible();
        const theirs = await publish(publisher);
        await expect(page.getByRole("dialog")).toHaveCount(0, {
          timeout: 10000,
        });
        await bar
          .getByRole("button", {
            name: de ? "Konflikte lösen" : "Resolve conflicts",
          })
          .click({ timeout: 10000 });
        await expect(
          bar.getByRole("button", { name: "Commit", exact: true }),
        ).toBeDisabled();
        const screen = page.getByRole("dialog");
        await expect(
          screen.getByRole("columnheader", {
            name: new RegExp(de ? "Neue Version" : "Theirs"),
          }),
        ).toContainText("Test administrator");
        await expect(
          screen.getByText("Private " + id, { exact: true }),
        ).toBeVisible();
        await screen
          .getByRole("button", {
            name: de ? "Eigene Änderung behalten" : "Keep yours",
          })
          .click();
        await expect(
          screen.getByRole("columnheader", {
            name: de ? "Ergebnis" : "Result",
          }),
        ).toBeVisible();
        await screen
          .getByRole("button", {
            name: de ? "Lösung anwenden" : "Apply resolution",
          })
          .click();
        await expect(screen).toHaveCount(0);
        await expect(
          bar.getByRole("button", { name: "Commit", exact: true }),
        ).toBeEnabled();
        const ours = await publish(page);
        const comparison = await page.request.get(
          "/api/versions/compare?from=" +
            String(theirs.number) +
            "&to=" +
            String(ours.number),
        );
        expect(await comparison.json()).toMatchObject({
          changes: expect.arrayContaining([
            expect.objectContaining({
              kind: "rule",
              id,
              before: expect.objectContaining({ name: "Published " + id }),
              after: expect.objectContaining({
                name: id,
                comment: "Private " + id,
              }),
            }),
          ]),
        });
      } finally {
        await other.close();
      }
    },
  );
}

for (const language of ["en", "de"] as const) {
  test(
    "shares a private Change set and switches between drafts in " + language,
    async ({ page, browser, baseURL }) => {
      test.setTimeout(60000);
      if (!baseURL) throw new Error("Missing fixture origin");
      const de = language === "de",
        other = await browser.newContext({ baseURL }),
        editor = await other.newPage();
      async function signIn(p: Page) {
        await p.goto("/");
        await p.getByRole("link", { name: "Sign in with Microsoft" }).click();
        await p.getByRole("link", { name: "Test Rule editor" }).click();
        await expect(p.getByRole("button", { name: "New Rule" })).toBeVisible();
        if (de) await p.getByRole("button", { name: "Deutsch" }).click();
      }
      try {
        await signIn(page);
        await signIn(editor);
        const editorId = (
          (await (
            await editor.request.get("/api/rule-base")
          ).json()) as RuleWorkspace
        ).authorId;
        const level = await page.request.put("/api/instance/approval", {
          headers: { origin: baseURL },
          data: { level: "four-eyes" },
        });
        expect(level.ok()).toBe(true);
        await page.goto("/#/changes");
        await page
          .getByRole("button", {
            name: de ? "Neues Change set" : "New Change set",
          })
          .click();
        const switcher = page.getByLabel(
          de ? "Change set wechseln" : "Switch Change set",
        );
        await expect(switcher).toBeVisible();
        const first = await switcher.inputValue();
        expect(first).toMatch(/^[a-f0-9-]{36}$/);
        const details = page.locator("summary").filter({
          hasText: de ? "Change-set-Details" : "Change set details",
        });
        await details.click();
        const name = "Urgent " + language;
        await page
          .getByLabel(de ? "Beschreibung" : "Description", { exact: true })
          .fill(name);
        await page
          .getByRole("button", {
            name: de ? "Details speichern" : "Save details",
          })
          .click();
        await expect(
          page.getByRole("heading", { name: new RegExp(name) }),
        ).toBeVisible();
        if (
          !(await page
            .getByLabel(
              de
                ? "Entra Object ID des Co-Editors"
                : "Co-editor Entra object ID",
            )
            .isVisible())
        )
          await details.click();
        await page
          .getByLabel(
            de ? "Entra Object ID des Co-Editors" : "Co-editor Entra object ID",
          )
          .fill(editorId);
        await page
          .getByRole("button", {
            name: de ? "Co-Editor hinzufügen" : "Add co-editor",
          })
          .click();
        await expect(
          page.getByRole("button", {
            name: de ? "Co-Editor entfernen" : "Remove co-editor",
          }),
        ).toBeVisible();
        await switcher.selectOption("new");
        await expect(switcher).not.toHaveValue(first);
        const second = await switcher.inputValue();
        await page.reload();
        await expect(switcher).toHaveValue(second);
        const shared = page.locator("article").filter({
          has: page.getByRole("heading", { name: new RegExp(name) }),
        });
        await shared
          .getByRole("button", { name: de ? "Aktuell machen" : "Make current" })
          .click();
        await expect(switcher).toHaveValue(first);
        const rulesTab = await other.newPage();
        await rulesTab.goto("/#/rules");
        await expect(
          rulesTab.getByRole("button", { name: de ? "Neue Rule" : "New Rule" }),
        ).toBeVisible();
        await expect
          .poll(async () =>
            (
              await rulesTab
                .getByLabel(de ? "Change set wechseln" : "Switch Change set")
                .locator("option")
                .allTextContents()
            ).join(" "),
          )
          .toContain(name);
        const selectedWorkspace = rulesTab.waitForResponse(
          async (response) =>
            response.url().endsWith("/api/rule-base") &&
            response.ok() &&
            ((await response.json()) as RuleWorkspace).changeSet?.id === first,
        );
        await editor.goto("/#/changes");
        await expect(editor.locator("article")).toHaveCount(1);
        await editor
          .getByRole("button", { name: de ? "Aktuell machen" : "Make current" })
          .click();
        await expect(
          editor.getByLabel(de ? "Change set wechseln" : "Switch Change set"),
        ).toHaveValue(first);
        await selectedWorkspace;
        await rulesTab.close();
        await editor.goto("/#/rules");
        await editor
          .getByRole("button", { name: de ? "Neue Rule" : "New Rule" })
          .click();
        const dialog = editor.getByRole("dialog");
        await dialog
          .getByLabel("Name", { exact: true })
          .fill("Shared " + language);
        await dialog
          .getByLabel("Source", { exact: true })
          .selectOption("fixture-zone");
        await dialog
          .getByRole("button", { name: de ? "Rule hinzufügen" : "Add Rule" })
          .click();
        await page.goto("/#/rules");
        await page.getByRole("button", { name: "Review", exact: true }).click();
        const review = page.getByRole("dialog", {
          name: "Review",
          exact: true,
        });
        await review
          .getByRole("button", {
            name: de ? "Einreichen" : "Submit",
            exact: true,
          })
          .click();
        if (de) {
          const independent = await browser.newContext({ baseURL });
          try {
            const reviewer = await independent.newPage();
            await reviewer.goto("/auth/login");
            await reviewer
              .getByRole("link", { name: "Access administrator" })
              .click();
            await reviewer.getByRole("button", { name: "Deutsch" }).click();
            await reviewer
              .getByRole("link", { name: "Inbox (1 offen)" })
              .click();
            const inbox = reviewer.getByRole("region", {
              name: "Wartet auf dich",
            });
            await inbox
              .getByRole("listitem")
              .filter({ hasText: first.slice(0, 8) })
              .getByRole("button", { name: "Review", exact: true })
              .click();
            await reviewer
              .getByRole("dialog", { name: "Review", exact: true })
              .getByRole("button", { name: "Freigeben", exact: true })
              .click();
            const challenge = reviewer.getByRole("dialog", {
              name: "Anmeldung bestätigen",
            });
            const opening = reviewer.waitForEvent("popup");
            await challenge
              .getByRole("button", {
                name: "Mit Microsoft anmelden",
                exact: true,
              })
              .click();
            await (
              await opening
            )
              .getByRole("link", { name: "Access administrator" })
              .click();
            await expect(challenge).toHaveCount(0);
            await expect(
              inbox.getByText(
                "Derzeit warten keine Änderungspakete auf dich.",
                { exact: true },
              ),
            ).toBeVisible({ timeout: 12000 });
            await expect(
              reviewer.getByRole("dialog", { name: "Review", exact: true }),
            ).toHaveCount(0);
          } finally {
            await independent.close();
          }
        } else
          await review
            .getByRole("button", { name: "Approve", exact: true })
            .click();
        await expect(
          review.getByRole("heading", {
            name: de ? "Freigegeben" : "Approved",
            exact: true,
          }),
        ).toBeVisible({ timeout: 12000 });
        await review
          .getByRole("button", {
            name: de ? "Review schließen" : "Close Review",
          })
          .click();
        await page.goto("/#/changes");
        await editor
          .getByRole("button", { name: "Commit", exact: true })
          .click();
        await expect(
          editor.getByRole("dialog").getByRole("textbox", {
            name: de ? "Beschreibung" : "Description",
            exact: true,
          }),
        ).toHaveValue(name);
        await editor
          .getByRole("button", {
            name: de ? "Version erstellen" : "Create Version",
          })
          .click();
        await expect(editor).toHaveURL(/#\/versions$/);
        await page.reload();
        await expect(switcher).toHaveValue(second);
        await expect(
          switcher.getByRole("option", { name: new RegExp(name) }),
        ).toHaveCount(0);
        const parked = page.getByRole("article").filter({
          has: page.getByRole("heading", {
            name: second.slice(0, 8),
            exact: true,
          }),
        });
        await expect(parked).toContainText(
          de ? "Aktuelles Change set" : "Current Change set",
        );
        await expect(shared).toContainText("Committed");
      } finally {
        await other.close();
      }
    },
  );
}
