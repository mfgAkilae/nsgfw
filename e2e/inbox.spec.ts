import type { Page } from "@playwright/test";
import { test } from "./isolated-settings.js";
import { expect } from "@playwright/test";

const proposalsTest = test.extend({ inbox: "proposals" });
const reviewTest = test.extend({ inbox: "review" });

async function addDraftRule(page: Page, name: string) {
  await page.goto("/#/rules");
  await page.getByRole("button", { name: "New Rule" }).click();
  const editor = page.getByRole("dialog");
  await editor.getByLabel("Name", { exact: true }).fill(name);
  await editor
    .getByLabel("Source", { exact: true })
    .selectOption("fixture-zone");
  await editor.getByRole("button", { name: "Add Rule" }).click();
  await expect(editor).toHaveCount(0);
}

const proposalsTitle =
  "uses the EN and DE Inbox to publish expiry and inventory proposals while retaining a private draft";
proposalsTest(proposalsTitle, async ({ page }) => {
  test.setTimeout(75000);
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Test administrator" }).click();
  await addDraftRule(page, "Parked private Rule");
  const current = async () =>
    (
      await page.request.get("/api/change-sets/current/preview")
    ).json() as Promise<{ setId: string; editCount: number; token: string }>;
  const parked = await current();
  expect(parked.editCount).toBe(1);

  await page
    .getByRole("link", { name: "Inbox (1 waiting)", exact: true })
    .click();
  await expect(page).toHaveURL(/#\/inbox$/);
  const inbox = page.getByRole("region", { name: "Waiting for you" });
  await expect(
    inbox.getByText("Expired deny Rule · prepared by the tool"),
  ).toBeVisible();
  await inbox
    .getByRole("button", { name: "Take over expiry Change set" })
    .click();
  const confirmation = page.getByRole("dialog", {
    name: "Take over expiry Change set",
  });
  await expect(confirmation).toContainText(
    "Your current Change set stays available",
  );
  await expect(
    confirmation.getByRole("button", { name: "Dismiss", exact: true }),
  ).toHaveCount(0);
  await confirmation.getByRole("button", { name: "Close Review" }).click();

  await page.getByRole("button", { name: "Deutsch" }).click();
  await expect(
    page.getByRole("link", { name: "Inbox (1 offen)", exact: true }),
  ).toBeVisible();
  const takeover = "Änderungspaket zum Regelablauf übernehmen";
  await page
    .getByRole("region", { name: "Wartet auf dich" })
    .getByRole("button", { name: takeover })
    .click();
  const [expiryClaim] = await Promise.all([
    page.waitForResponse(
      (response) =>
        /\/api\/instance\/rule-expiry\/[^/]+\/claim$/.test(
          new URL(response.url()).pathname,
        ) && response.request().method() === "POST",
    ),
    page
      .getByRole("dialog", { name: takeover })
      .getByRole("button", { name: takeover })
      .click(),
  ]);
  expect(expiryClaim.status()).toBe(200);
  await expect(
    page.getByRole("region", { name: "Wartet auf dich" }),
  ).toContainText("Bereit zum Commit");

  await page.getByRole("button", { name: "English" }).click();
  const bar = page.getByRole("complementary", { name: "Current Change set" });
  await expect.poll(async () => (await current()).setId).not.toBe(parked.setId);
  await expect(bar.getByRole("combobox")).toBeVisible();
  await expect(
    bar.getByRole("option").filter({ hasText: parked.setId.slice(0, 8) }),
  ).toHaveCount(1);
  const commitButton = bar.getByRole("button", {
    name: "Commit",
    exact: true,
  });
  await expect(commitButton).toBeEnabled();
  await inbox.getByRole("button", { name: "Review", exact: true }).click();
  const review = page.getByRole("dialog", { name: "Review", exact: true });
  await expect(
    review.getByRole("heading", { name: "Planned writes" }),
  ).toBeVisible();
  await review.getByRole("button", { name: "Close Review" }).click();
  await commitButton.click();
  const commit = page.getByRole("dialog", { name: "Commit Change set" });
  await commit.getByLabel("Description").fill("Publish the expired deny Rule");
  await commit.getByRole("button", { name: "Create Version" }).click();
  await expect(page).toHaveURL(/#\/versions$/);
  await expect(
    page.getByRole("link", { name: "Inbox (0 waiting)", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("row").filter({ hasText: "Publish the expired deny Rule" }),
  ).toContainText("V1");
  const v0 = await page.request.get("/api/versions/0/export");
  const v1 = await page.request.get("/api/versions/1/export");
  expect(v0.ok()).toBe(true);
  expect(v1.ok()).toBe(true);
  const prior = (
    (await v0.json()) as { rules: { id: string; enabled: boolean }[] }
  ).rules;
  expect(prior).toHaveLength(1);
  expect(prior[0]).toMatchObject({ id: "expired-test-deny", enabled: true });
  expect(((await v1.json()) as { rules: unknown[] }).rules).toEqual([
    { ...prior[0], enabled: false },
  ]);
  await expect
    .poll(current)
    .toMatchObject({ setId: parked.setId, editCount: 1 });
  await page.goto("/#/rules");
  await expect(
    page.getByRole("grid").getByText("Parked private Rule", { exact: true }),
  ).toBeVisible();

  expect((await page.request.post("/fixture/inventory-adopt")).ok()).toBe(true);
  const proposal = async () => {
    const response = await page.request.get("/api/change-sets/reviews");
    expect(response.ok()).toBe(true);
    const entries = (await response.json()) as {
      id: string;
      claimKind?: string;
      readyToClaim?: boolean;
    }[];
    return entries.find(
      (entry) => entry.claimKind === "inventoryAdopt" && entry.readyToClaim,
    );
  };
  await expect
    .poll(
      async () => {
        expect(
          (await page.request.post("/fixture/inventory-adopt-worker")).ok(),
        ).toBe(true);
        return proposal();
      },
      { timeout: 20000 },
    )
    .toMatchObject({ claimKind: "inventoryAdopt", readyToClaim: true });
  const adopt = await proposal();
  if (!adopt) throw new Error("Missing ready inventory Adopt proposal");
  await page
    .getByRole("link", { name: "Inbox (1 waiting)", exact: true })
    .click();
  await expect(
    inbox.getByRole("button", {
      name: "Take over inventory Adopt",
      exact: true,
    }),
  ).toBeVisible();

  const claimPath = "/api/instance/inventory-adopt/" + adopt.id + "/claim";
  expect(
    (await page.request.post("/fixture/inventory-adopt-unavailable")).ok(),
  ).toBe(true);
  const unavailable = await page.request.post(claimPath, {
    headers: { origin: new URL(page.url()).origin },
  });
  expect(unavailable.status()).toBe(409);
  await expect(
    page.getByRole("link", { name: "Inbox (0 waiting)", exact: true }),
  ).toBeVisible({ timeout: 10000 });
  expect(
    (await (await page.request.get("/api/me/inbox")).json()) as unknown,
  ).toEqual([]);
  await expect(
    inbox.getByRole("button", { name: "Take over inventory Adopt" }),
  ).toHaveCount(0);

  expect((await page.request.post("/fixture/inventory-adopt")).ok()).toBe(true);
  await expect
    .poll(proposal, { timeout: 10000 })
    .toMatchObject({ id: adopt.id });
  await page.getByRole("button", { name: "Deutsch" }).click();
  await expect(
    page.getByRole("link", { name: "Inbox (1 offen)", exact: true }),
  ).toBeVisible({ timeout: 12000 });
  const adoptLabel = "Inventory-Adopt übernehmen";
  await page
    .getByRole("region", { name: "Wartet auf dich" })
    .getByRole("button", { name: adoptLabel, exact: true })
    .click();
  const adoptConfirmation = page.getByRole("dialog", { name: adoptLabel });
  const [claim] = await Promise.all([
    page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === claimPath &&
        response.request().method() === "POST",
    ),
    adoptConfirmation.getByRole("button", { name: adoptLabel }).click(),
  ]);
  expect(claim.status()).toBe(200);
  await expect(adoptConfirmation).toHaveCount(0);
  await expect.poll(current).toMatchObject({ setId: adopt.id });

  await page.getByRole("button", { name: "English" }).click();
  await expect(
    bar.getByRole("option").filter({ hasText: parked.setId.slice(0, 8) }),
  ).toHaveCount(1);
  await commitButton.click();
  await commit
    .getByLabel("Description")
    .fill("Adopt the observed Azure inventory");
  const [publication] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/versions") &&
        response.request().method() === "POST",
    ),
    commit.getByRole("button", { name: "Create Version" }).click(),
  ]);
  expect(publication.status()).toBe(201);
  await expect(page).toHaveURL(/#\/versions$/);
  await expect(
    page
      .getByRole("row")
      .filter({ hasText: "Adopt the observed Azure inventory" }),
  ).toContainText("V2");
  const adopted = await page.request.get("/api/versions/2/export");
  expect(adopted.ok()).toBe(true);
  expect(await adopted.json()).toMatchObject({
    commit: { setId: adopt.id },
    rules: [{ ...prior[0], enabled: false }],
  });
  await expect(
    page.getByRole("link", { name: "Inbox (0 waiting)", exact: true }),
  ).toBeVisible();
  await expect
    .poll(current)
    .toMatchObject({ setId: parked.setId, editCount: 1 });
  await page.goto("/#/rules");
  await expect(
    page.getByRole("grid").getByText("Parked private Rule", { exact: true }),
  ).toBeVisible();
});

const reviewTitle =
  "handles rejection, resubmission, revoked access and Recovery from a loaded Inbox";
reviewTest(reviewTitle, async ({ page, browser }) => {
  test.setTimeout(55000);
  await page.goto("/auth/login");
  await page.getByRole("link", { name: "Test Rule editor" }).click();
  await page.goto("/#/admin/instance");
  await page.getByLabel("Instance Approval level").selectOption("four-eyes");
  await page.getByRole("button", { name: "Save Approval level" }).click();
  await expect(
    page.getByText("Approval level saved.", { exact: true }),
  ).toBeVisible();
  await addDraftRule(page, "Rule requiring review");
  await expect
    .poll(async () => {
      const response = await page.request.get(
        "/api/change-sets/current/preview",
      );
      expect(response.status()).toBe(200);
      return response.json() as Promise<{ summary?: { status: string } }>;
    })
    .toMatchObject({ summary: { status: "ready" } });
  const bar = page.getByRole("complementary", { name: "Current Change set" });
  await bar.getByRole("button", { name: "Review", exact: true }).click();
  const draft = page.getByRole("dialog", { name: "Review", exact: true });
  await draft.getByLabel("Description").fill("Review the private Rule");
  await draft.getByRole("button", { name: "Submit", exact: true }).click();
  await expect(
    draft.getByRole("heading", { name: "Submitted", exact: true }),
  ).toBeVisible();
  await draft.getByRole("button", { name: "Close Review" }).click();
  await page.goto("/#/changes");
  await page
    .getByRole("button", { name: "New Change set", exact: true })
    .click();

  const origin = new URL(page.url()).origin;
  const headers = { origin };
  const grant = async (role: string) => {
    const response = await page.request.put("/api/access/assignments", {
      headers,
      data: {
        scope: "instance",
        kind: "user",
        principalId: "00000000-0000-4000-8000-000000000079",
        role,
      },
    });
    expect(response.status()).toBe(204);
  };
  await grant("approver");
  const context = await browser.newContext({ baseURL: origin });
  const reviewer = await context.newPage();
  try {
    await reviewer.goto("/auth/login");
    await reviewer.getByRole("link", { name: "Test guest" }).click();
    await reviewer
      .getByRole("link", { name: "Inbox (1 waiting)", exact: true })
      .click();
    await reviewer
      .getByRole("region", { name: "Waiting for you" })
      .getByRole("button", { name: "Review", exact: true })
      .click();
    const review = reviewer.getByRole("dialog", {
      name: "Review",
      exact: true,
    });
    await review
      .getByRole("textbox", { name: /Rejection reason/ })
      .fill("Confirm the affected Zone.");
    const [decision] = await Promise.all([
      reviewer.waitForResponse((response) =>
        response.url().endsWith("/decision"),
      ),
      review.getByRole("button", { name: "Reject", exact: true }).click(),
    ]);
    expect(decision.status()).toBe(204);
    await page.getByRole("button", { name: "Deutsch" }).click();
    await page
      .getByRole("link", { name: "Inbox (1 offen)", exact: true })
      .click();
    const rejected = page.getByRole("region", { name: "Wartet auf dich" });
    await expect(
      rejected.getByText("Confirm the affected Zone.", { exact: true }),
    ).toBeVisible();
    await rejected.getByRole("button", { name: "Review", exact: true }).click();
    await expect(draft).toContainText("Confirm the affected Zone.");
    await expect(draft).toContainText("Rule requiring review");
    await draft
      .getByRole("button", { name: "Einreichen", exact: true })
      .click();
    await expect(
      page.getByRole("link", { name: "Inbox (0 offen)", exact: true }),
    ).toBeVisible();

    // The other browser polls every 5s. Allow for the response and render
    // even when resubmission lands just after a poll.
    await expect(
      reviewer.getByRole("link", { name: "Inbox (1 waiting)", exact: true }),
    ).toBeVisible({ timeout: 10000 });
    await reviewer.getByRole("button", { name: "Close Review" }).click();
    const oldInbox = await reviewer.request.get("/api/me/inbox");
    expect(oldInbox.ok()).toBe(true);
    const [loaded] = (await oldInbox.json()) as {
      id: string;
      revision: number;
    }[];
    if (!loaded) throw new Error("Missing loaded review");
    await grant("viewer");
    await expect(
      reviewer.getByRole("link", { name: "Inbox (0 waiting)", exact: true }),
    ).toBeVisible({ timeout: 10000 });
    const forbidden = await reviewer.request.post(
      "/api/change-sets/" + loaded.id + "/decision",
      {
        headers,
        data: {
          decision: "reject",
          revision: loaded.revision,
          comment: "Stale review",
        },
      },
    );
    expect(forbidden.status()).toBe(403);

    await grant("approver");
    await expect(
      reviewer.getByRole("link", { name: "Inbox (1 waiting)", exact: true }),
    ).toBeVisible({ timeout: 10000 });
    const reason = "Inbox Recovery drill";
    const recovery = await page.request.post("/api/instance/recovery", {
      headers,
      data: { reason },
    });
    expect(recovery.status()).toBe(204);
    await expect(
      reviewer.getByRole("status").filter({ hasText: reason }),
    ).toBeVisible({ timeout: 10000 });
    expect((await reviewer.request.get("/api/me/inbox")).status()).toBe(401);
    await page.reload();
    await expect(
      page.getByRole("status").filter({ hasText: reason }),
    ).toBeVisible();
    expect((await page.request.get("/api/health/readiness")).status()).toBe(
      401,
    );
    await page
      .getByRole("link", {
        name: /Sign in with Microsoft|Mit Microsoft anmelden/,
      })
      .click();
    await page.getByRole("link", { name: "Test administrator" }).click();
    await expect(page.getByRole("link", { name: /^Inbox/ })).toBeVisible();
    const health = await page.request.get("/api/health/readiness");
    expect(health.status()).toBe(200);
    const report: unknown = await health.json();
    expect(report).toHaveProperty("problems");
    if (process.env.NSGFW_IMAGE_TEST) expect(report).toHaveProperty("jobs", []);
  } finally {
    await context.close();
  }
});

proposalsTest(
  "filters All Change sets and takes over a tool row in German",
  async ({ page }) => {
    await page.goto("/");
    await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
    await page.getByRole("link", { name: "Test administrator" }).click();
    await page.goto("/#/changes");
    await expect(
      page.getByRole("heading", { name: "All Change sets" }),
    ).toBeVisible();
    await page.getByRole("button", { name: /By the tool/ }).click();
    const row = page
      .locator("article.set-row")
      .filter({ hasText: "tool:rule-expiry" });
    await expect(row).toBeVisible();
    await page.getByRole("button", { name: "Deutsch" }).click();
    await expect(
      page.getByRole("heading", { name: "Alle Änderungspakete" }),
    ).toBeVisible();
    await row.getByRole("button", { name: "Übernehmen", exact: true }).click();
    await page
      .getByRole("dialog", { name: "Übernehmen" })
      .getByRole("button", { name: "Übernehmen", exact: true })
      .click();
    await expect(row).toHaveCount(0);
  },
);

for (const producer of ["expired deny", "inventory Adopt"] as const) {
  proposalsTest(
    `dismisses an escalated ${producer} from the personal Inbox`,
    async ({ page }) => {
      await page.goto("/");
      await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
      await page.getByRole("link", { name: "Test administrator" }).click();
      await expect(page.getByRole("link", { name: /Inbox/ })).toBeVisible();
      const initial = await page.request.get("/api/me/inbox");
      expect(initial.status()).toBe(200);
      const entries = (await initial.json()) as { id: string; kind: string }[];
      const expiry = entries.find((entry) => entry.kind === "expiryCommit");
      if (producer === "expired deny") expect(expiry).toBeDefined();
      await page.goto("/#/admin/instance");
      await page
        .getByLabel("Instance Approval level")
        .selectOption("four-eyes");
      await page.getByRole("button", { name: "Save Approval level" }).click();
      await expect(
        page.getByText("Approval level saved.", { exact: true }),
      ).toBeVisible();
      if (producer === "inventory Adopt") {
        expect((await page.request.post("/fixture/inventory-adopt")).ok()).toBe(
          true,
        );
      }
      const origin = new URL(page.url()).origin;
      await expect
        .poll(
          async () => {
            expect(
              (await page.request.post("/fixture/inventory-adopt-worker")).ok(),
            ).toBe(true);
            const entries = (await (
              await page.request.get("/api/change-sets/reviews")
            ).json()) as { id: string; revision: number; claimKind?: string }[];
            const proposal = entries.find((entry) =>
              producer === "inventory Adopt"
                ? entry.claimKind === "inventoryAdopt"
                : entry.id === expiry?.id,
            );
            if (!proposal) return undefined;
            return (
              await page.request.post(
                "/api/change-sets/" + proposal.id + "/decision",
                {
                  headers: { origin },
                  data: {
                    decision: "reject",
                    revision: proposal.revision,
                    comment: "Keep the current policy",
                  },
                },
              )
            ).status();
          },
          { timeout: 20000 },
        )
        .toBe(204);
      await page.goto("/#/inbox");
      const row = page.getByRole("listitem").filter({
        hasText:
          producer === "inventory Adopt"
            ? "Inventory Adopt needs an administrator"
            : "Expired deny Rule · needs an administrator",
      });
      if (producer === "expired deny") {
        await row.getByRole("button", { name: "Review", exact: true }).click();
        await page
          .getByRole("dialog")
          .getByRole("button", { name: "Dismiss", exact: true })
          .click();
      } else {
        await row.getByRole("button", { name: "Dismiss", exact: true }).click();
      }
      const dialog = page.getByRole("dialog", { name: "Dismiss" });
      await expect(
        dialog.getByRole("button", { name: "Dismiss", exact: true }),
      ).toBeDisabled();
      if (producer === "inventory Adopt") {
        expect(
          (
            await page.request.post("/fixture/inventory-adopt-unavailable")
          ).ok(),
        ).toBe(true);
      }
      await dialog
        .getByLabel("Reason for dismissal")
        .fill("Keep the current policy");
      const action =
        producer === "expired deny" ? "/dismiss-expiry" : "/dismiss";
      const [dismissed] = await Promise.all([
        page.waitForResponse(
          (response) =>
            response.request().method() === "POST" &&
            response.url().endsWith(action),
        ),
        dialog.getByRole("button", { name: "Dismiss", exact: true }).click(),
      ]);
      expect(dismissed.status()).toBe(204);
      await expect(dialog).toHaveCount(0);
      await expect(row).toHaveCount(0);
    },
  );
}
