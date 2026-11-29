import { expect, test, type Page } from "@playwright/test";
import type { RuleWorkspace } from "../apps/web/src/rule-api.js";
const base =
  "http://127.0.0.1:" + (process.env.SCHEDULE_FIXTURE_PORT ?? "18126");
test.use({ baseURL: base, viewport: { width: 1500, height: 900 } });
async function current(page: Page) {
  return (await (
    await page.request.get("/api/change-sets/current/preview")
  ).json()) as {
    setId: string;
    revision: number;
    token: string;
    summary?: { status: string };
    schedule?: { id: string };
  };
}
async function createRule(page: Page, id: string, action: "allow" | "deny") {
  const ws = (await (
    await page.request.get("/api/rule-base")
  ).json()) as RuleWorkspace;
  const result = await page.request.put("/api/rules/" + id, {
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
        enabled: true,
        action,
        comment: "",
        ticketReference: "",
      },
    },
  });
  expect(result.status(), await result.text()).toBe(200);
  await expect
    .poll(async () => (await current(page)).summary?.status, { timeout: 15000 })
    .toBe("ready");
  return current(page);
}

for (const { de, emergency } of [
  { de: false, emergency: false },
  { de: true, emergency: false },
  { de: false, emergency: true },
  { de: true, emergency: true },
])
  test(
    "Approve a rebased Preview and recover from scheduled Stage 1 failure " +
      (de ? "DE" : "EN") +
      (emergency ? " after Emergency Commit" : ""),
    async ({ page, browser }) => {
      test.setTimeout(60000);
      const ctx = await browser.newContext({ baseURL: base }),
        reviewer = await ctx.newPage();
      const suffix = (emergency ? "emergency-" : "") + (de ? "de" : "en");
      const name = "scheduled-" + suffix,
        parallel = "parallel-" + suffix;
      try {
        for (const tab of [page, reviewer]) {
          await tab.goto("/");
          await tab
            .getByRole("link", { name: "Sign in with Microsoft" })
            .click();
          await tab.getByRole("link", { name: "Test Rule editor" }).click();
          await expect(tab.getByRole("searchbox")).toBeVisible();
          const lang = tab.getByRole("button", {
            name: de ? "Deutsch" : "English",
            exact: true,
          });
          if (await lang.isVisible()) await lang.click();
        }
        const draft = await createRule(page, name, "deny");
        await page.reload();
        await page.getByRole("button", { name: "Review", exact: true }).click();
        const review = page.getByRole("dialog");
        await review
          .getByLabel(de ? "Beschreibung" : "Description", { exact: true })
          .fill(name);
        await review
          .getByRole("button", {
            name: de ? "Einreichen" : "Submit",
            exact: true,
          })
          .click();
        const show = async () => {
          await reviewer.goto("/#/inbox");
          await reviewer.reload();
          const entry = reviewer
            .getByRole("region", {
              name: de ? "Wartet auf dich" : "Waiting for you",
            })
            .getByRole("listitem")
            .filter({ hasText: draft.setId.slice(0, 8) });
          const [response] = await Promise.all([
            reviewer.waitForResponse(
              (r) =>
                r.request().method() === "GET" &&
                new URL(r.url()).pathname.match(
                  new RegExp(
                    "^/api/change-sets/" + draft.setId + "/previews/[0-9]+$",
                  ),
                ) !== null,
            ),
            entry.getByRole("button", { name: "Review", exact: true }).click(),
          ]);
          expect(response.status()).toBe(200);
          return reviewer.getByRole("dialog");
        };
        const approve = async (tab: Page) => {
          const response = tab.waitForResponse(
            (r) =>
              r.request().method() === "POST" && r.url().endsWith("/decision"),
          );
          await tab
            .getByRole("dialog")
            .getByRole("button", {
              name: de ? "Freigeben" : "Approve",
              exact: true,
            })
            .click();
          const approval = await response;
          expect(approval.request().postDataJSON()).toMatchObject({
            approvalKey: expect.stringMatching(/^[0-9a-f]{64}$/),
          });
          expect(approval.status()).toBe(204);
        };
        await show();
        await approve(reviewer);
        // Publish a separate Rule in the same Zone. Its new target policy is
        // visible on the author's real rebased revision in both Review and Commit.
        const sibling = await createRule(reviewer, parallel, "allow");
        const path = "/api/change-sets/" + sibling.setId;
        const list = (await (
          await reviewer.request.get("/api/change-sets")
        ).json()) as { token: string };
        expect(
          (
            await reviewer.request.put(path + "/details", {
              headers: { origin: base },
              data: { token: list.token, description: parallel, ticket: "" },
            })
          ).status(),
        ).toBe(204);
        if (emergency) {
          await reviewer.goto("/#/rules");
          await reviewer.reload();
          await reviewer
            .getByRole("button", { name: "Emergency Commit", exact: true })
            .click();
          const modal = reviewer.getByRole("dialog", {
            name: "Emergency Commit",
            exact: true,
          });
          await expect(
            modal.getByLabel(de ? "Commit planen" : "Schedule Commit"),
          ).toHaveCount(0);
          await modal
            .getByLabel(
              de ? "Begründung für den Emergency Commit" : "Emergency reason",
            )
            .fill(parallel);
          const published = reviewer.waitForResponse(
            (r) =>
              r.request().method() === "POST" &&
              r.url().endsWith("/api/versions/emergency"),
          );
          await modal
            .getByRole("button", { name: "Emergency Commit", exact: true })
            .click();
          expect((await published).status()).toBe(201);
          await page
            .getByRole("button", {
              name: de ? "Review schließen" : "Close Review",
              exact: true,
            })
            .click();
          await page.goto("/#/changes");
          const owed = page.locator("article").filter({ hasText: parallel });
          await owed
            .getByRole("button", {
              name: de ? "Nachträglich freigeben" : "Approve afterwards",
              exact: true,
            })
            .click();
          await expect(owed).toHaveCount(0);
          await show();
        } else {
          for (const [tab, decision] of [
            [reviewer, "submit"],
            [page, "approve"],
          ] as const) {
            const approvalKey =
              decision === "approve"
                ? (
                    (await (
                      await tab.request.get(
                        path + "/previews/" + String(sibling.revision),
                      )
                    ).json()) as { approvalKey: string }
                  ).approvalKey
                : undefined;
            const res = await tab.request.post(path + "/decision", {
              headers: { origin: base },
              data: { decision, revision: sibling.revision, approvalKey },
            });
            expect(res.status(), await res.text()).toBe(204);
          }
          const fresh = await current(reviewer);
          const committed = await reviewer.request.post("/api/versions", {
            headers: { origin: base },
            data: {
              setId: sibling.setId,
              revision: fresh.revision,
              token: fresh.token,
              description: parallel,
            },
          });
          expect(committed.status(), await committed.text()).toBe(201);
        }
        await expect
          .poll(async () => (await current(page)).summary?.status, {
            timeout: 15000,
          })
          .toBe("ready");
        const decision = reviewer.getByRole("dialog");
        await expect(
          decision.getByRole("heading", {
            name: de ? "Eingereicht" : "Submitted",
            exact: true,
          }),
        ).toBeVisible({ timeout: 15000 });
        await decision
          .locator("summary")
          .filter({ hasText: "zone:fixture-zone" })
          .click();
        await expect(
          decision.getByText(de ? "Genehmigte Preview" : "Approved Preview", {
            exact: true,
          }),
        ).toBeVisible();
        await expect(
          decision.getByText(de ? "Aktuelle Preview" : "Current Preview", {
            exact: true,
          }),
        ).toBeVisible();
        await expect(
          decision.locator("mark").filter({ hasText: parallel }).first(),
        ).toBeVisible();
        await approve(reviewer);
        await page.goto("/#/rules");
        await page.reload();
        await page.getByRole("button", { name: "Commit", exact: true }).click();
        const commit = page.getByRole("dialog");
        await expect(
          commit.locator("mark").filter({ hasText: parallel }).first(),
        ).toBeVisible();
        await commit
          .getByLabel(de ? "Commit planen" : "Schedule Commit", {
            exact: true,
          })
          .check();
        await commit
          .getByLabel(de ? "Commit-Zeitpunkt (UTC)" : "Commit time (UTC)")
          .fill(new Date(Date.now() + 3600000).toISOString().slice(0, 16));
        await commit
          .getByRole("button", {
            name: de ? "Zeitplan speichern" : "Save schedule",
          })
          .click();
        await expect(
          page.getByRole("button", {
            name: de ? "Zeitplan aufheben" : "Cancel schedule",
          }),
        ).toBeVisible();
        const ran = await page.request.post(
          "/fixture/scheduled-stage-one/" + draft.setId,
        );
        expect(ran.status(), await ran.text()).toBe(200);
        expect(await ran.json()).toEqual({ checks: 1 });
        await page.goto("/#/inbox");
        await page.reload();
        await expect(
          page.getByText(
            de ? "Geplanter Commit fehlgeschlagen" : "Scheduled Commit failed",
            { exact: true },
          ),
        ).toBeVisible();
        await expect(page.getByText(/Stage 1 [Pp]re-check/)).toContainText(
          draft.setId,
        );
        await expect(
          page.getByRole("button", {
            name: de ? "Zeitplan aufheben" : "Cancel schedule",
          }),
        ).toHaveCount(0);
        await page.goto("/#/changes");
        await expect(
          page.getByRole("article").filter({
            has: page.getByRole("heading", {
              name: new RegExp("^" + draft.setId.slice(0, 8)),
            }),
          }),
        ).toContainText(de ? "Freigegeben" : "Approved");
      } finally {
        await ctx.close();
      }
    },
  );
