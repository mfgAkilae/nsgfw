import { test, expect } from "@playwright/test";
import type { RuleWorkspace } from "../apps/web/src/rule-api.js";
const base = "http://127.0.0.1:" + (process.env.FOLDER_COMMIT_PORT ?? "18118");
test.use({ baseURL: base, viewport: { width: 1500, height: 900 } });
interface PreviewState {
  summary?: { status: string };
  folderEditsSinceApproval?: { name: string }[];
}
for (const de of [false, true])
  test(
    "Folder through Commit and Restore " + (de ? "DE" : "EN"),
    async ({ page }) => {
      // This serial workflow publishes three Versions and builds a Restore draft.
      test.setTimeout(45000);
      const commitDialog = page.getByRole("dialog", {
        name: de ? "Change set committen" : "Commit Change set",
      });
      async function publishVersion(description: string) {
        await page.getByRole("button", { name: "Commit", exact: true }).click();
        await commitDialog
          .getByLabel(de ? "Beschreibung" : "Description", { exact: true })
          .fill(description);
        const published = page.waitForResponse(
          (r) =>
            r.request().method() === "POST" &&
            new URL(r.url()).pathname === "/api/versions",
        );
        await commitDialog
          .getByRole("button", {
            name: de ? "Version erstellen" : "Create Version",
            exact: true,
          })
          .click();
        const response = await published;
        expect(response.status()).toBe(201);
        await expect(page).toHaveURL(/#\/versions$/);
      }

      await page.goto("/");
      await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
      await page.getByRole("link", { name: "Test Rule editor" }).click();
      await expect(page.getByRole("searchbox")).toBeVisible();
      const language = page.getByRole("button", {
        name: de ? "Deutsch" : "English",
        exact: true,
      });
      if (await language.isVisible()) await language.click();
      const name = "Review " + (de ? "DE" : "EN");
      page.once("dialog", (dialog) => {
        void dialog.accept(name);
      });
      await page
        .getByRole("button", {
          name: de ? "Neuer Ordner" : "New folder",
          exact: true,
        })
        .click();
      await expect(
        page.getByRole("button", {
          name: (de ? "Ordner einklappen" : "Collapse folder") + " · " + name,
        }),
      ).toBeVisible();
      await expect(
        page.getByText(
          de
            ? "In Azure ändert sich nichts · Keine Freigabe nötig"
            : "Nothing changes in Azure · No Approval needed",
          { exact: true },
        ),
      ).toBeVisible();
      const versionRow = (description: string) =>
        page
          .getByRole("row")
          .filter({
            has: page.getByRole("cell", { name: description, exact: true }),
          })
          .getByRole("rowheader");
      await publishVersion(name);
      const version = await versionRow(name).innerText();
      await page.goto("/#/rules");
      await expect(
        page.getByRole("button", {
          name: (de ? "Ordner einklappen" : "Collapse folder") + " · " + name,
        }),
      ).toBeVisible();

      const renamed = name + " 2";
      await page
        .getByRole("button", {
          name: (de ? "Ordner umbenennen" : "Rename folder") + " · " + name,
        })
        .click();
      const rename = page.getByRole("textbox", {
        name: de ? "Ordnername" : "Folder name",
      });
      await rename.fill(renamed);
      await rename.press("Enter");
      await expect(
        page.getByRole("button", {
          name:
            (de ? "Ordner einklappen" : "Collapse folder") + " · " + renamed,
        }),
      ).toBeVisible();
      await publishVersion(renamed);
      const head = Number((await versionRow(renamed).innerText()).slice(1));
      const restore = (de ? "Restore auf " : "Restore to ") + version;
      const restorePath = "/api/versions/" + version.slice(1) + "/restore";
      const restoreResponse = (method: "GET" | "POST") =>
        page.waitForResponse(
          (r) =>
            r.request().method() === method &&
            new URL(r.url()).pathname === restorePath,
        );
      const proposed = restoreResponse("GET");
      await page.getByRole("button", { name: restore, exact: true }).click();
      const proposal = await proposed;
      expect(proposal.status()).toBe(200);
      const create = page
        .getByRole("dialog", { name: restore, exact: true })
        .getByRole("button", {
          name: de ? "Change set erstellen" : "Create Change set",
        });
      await expect(create).toBeEnabled();
      const created = restoreResponse("POST");
      await create.click();
      const draft = await created;
      expect(draft.request().postDataJSON()).toMatchObject({ head });
      expect(draft.status()).toBe(201);
      const review = page.getByRole("dialog", { name: "Review", exact: true });
      await expect(review).toContainText(name);
      await review
        .getByRole("button", {
          name: de ? "Review schließen" : "Close Review",
        })
        .click();
      await page.goto("/#/rules");
      await expect(
        page.getByRole("button", {
          name: (de ? "Ordner einklappen" : "Collapse folder") + " · " + name,
          exact: true,
        }),
      ).toBeVisible();
      await publishVersion(restore);
      const restoredVersion = page.getByRole("row").filter({
        has: page.getByRole("rowheader", {
          name: "V" + String(head + 1),
          exact: true,
        }),
      });
      await expect(restoredVersion).toContainText(restore);
    },
  );

for (const de of [false, true])
  test(
    "Folder edit since approval in visible Commit dialog " + (de ? "DE" : "EN"),
    async ({ page, browser }) => {
      const other = await browser.newContext({ baseURL: base });
      try {
        const reviewer = await other.newPage();
        for (const p of [page, reviewer]) {
          await p.goto("/");
          await p.getByRole("link", { name: "Sign in with Microsoft" }).click();
          await p.getByRole("link", { name: "Test Rule editor" }).click();
          await expect(p.getByRole("searchbox")).toBeVisible();
        }
        const language = page.getByRole("button", {
          name: de ? "Deutsch" : "English",
          exact: true,
        });
        if (await language.isVisible()) await language.click();
        const name = "Approved " + (de ? "DE" : "EN");
        page.once("dialog", (dialog) => {
          void dialog.accept(name);
        });
        await page
          .getByRole("button", {
            name: de ? "Neuer Ordner" : "New folder",
            exact: true,
          })
          .click();
        const renamer = (n: string) =>
          page.getByRole("button", {
            name: (de ? "Ordner umbenennen" : "Rename folder") + " · " + n,
          });
        await expect(renamer(name)).toBeVisible();
        const state = async () =>
          (await (
            await page.request.get("/api/rule-base")
          ).json()) as RuleWorkspace;
        const ws = await state(),
          id = "review-rule-" + (de ? "de" : "en");
        const r = await page.request.put("/api/rules/" + id, {
          headers: { origin: base },
          data: {
            token: ws.token,
            verb: "create",
            rule: {
              id,
              name: id,
              source: ["fixture-zone"],
              destination: ["fixture-zone"],
              service: ["builtin:any-service"],
              owner: { kind: "group", id: "ops" },
              enabled: false,
              action: "deny",
              comment: "",
              ticketReference: "",
            },
          },
        });
        expect(r.status(), await r.text()).toBe(200);
        const fresh = (await r.json()) as RuleWorkspace;
        if (!fresh.changeSet) throw new Error("Missing current Change set");
        const path = "/api/change-sets/" + fresh.changeSet.id;
        const list = (await (
          await page.request.get("/api/change-sets")
        ).json()) as { token: string };
        const details = await page.request.put(path + "/details", {
          headers: { origin: base },
          data: { token: list.token, description: name, ticket: "" },
        });
        expect(details.status(), await details.text()).toBe(204);
        const readPreview = async () =>
          (await (
            await page.request.get("/api/change-sets/current/preview")
          ).json()) as PreviewState;
        await expect
          .poll(async () => (await readPreview()).summary?.status, {
            timeout: 15000,
          })
          .toBe("ready");
        for (const [actor, decision] of [
          [page, "submit"],
          [reviewer, "approve"],
        ] as const) {
          const approvalKey =
            decision === "approve"
              ? (
                  (await (
                    await actor.request.get(
                      path + "/previews/" + String(fresh.changeSet.revision),
                    )
                  ).json()) as { approvalKey: string }
                ).approvalKey
              : undefined;
          const res = await actor.request.post(path + "/decision", {
            headers: { origin: base },
            data: { revision: fresh.changeSet.revision, decision, approvalKey },
          });
          expect(res.status(), await res.text()).toBe(204);
        }
        await page.reload();
        await renamer(name).click();
        const input = page.getByRole("textbox", {
          name: de ? "Ordnername" : "Folder name",
        });
        const renamed = name + " final";
        await input.fill(renamed);
        await input.press("Enter");
        await expect(renamer(renamed)).toBeVisible();
        await expect
          .poll(
            async () =>
              (await readPreview()).folderEditsSinceApproval?.[0]?.name,
          )
          .toBe(renamed);
        await page.getByRole("button", { name: "Commit", exact: true }).click();
        const dialog = page.getByRole("dialog", {
          name: de ? "Change set committen" : "Commit Change set",
        });
        await expect(
          dialog.getByRole("heading", {
            name: de
              ? "Ordneränderungen seit der Freigabe"
              : "Folder edits since approval",
          }),
        ).toBeVisible();
        await expect(
          dialog.getByRole("listitem").filter({ hasText: renamed }),
        ).toBeVisible();
        const received = page.waitForResponse(
          (r) =>
            r.request().method() === "POST" &&
            new URL(r.url()).pathname === "/api/versions",
        );
        await dialog
          .getByRole("button", {
            name: de ? "Version erstellen" : "Create Version",
            exact: true,
          })
          .click();
        expect((await received).status()).toBe(201);
        await expect(page).toHaveURL(/#\/versions$/);
      } finally {
        await other.close();
      }
    },
  );
