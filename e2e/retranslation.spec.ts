import { expect } from "@playwright/test";
import { test } from "./isolated-settings.ts";

test.use({ retranslation: true });

interface Proposal {
  id: string;
  revision: number;
  kind: string;
}

for (const labels of [
  {
    language: "EN",
    waiting: "Inbox (1 waiting)",
    empty: "Inbox (0 waiting)",
    heading: "Waiting for you",
    title: "Re-translation",
    publish: "Create Version",
    reject: "Reject",
  },
  {
    language: "DE",
    waiting: "Inbox (1 offen)",
    empty: "Inbox (0 offen)",
    heading: "Wartet auf dich",
    title: "Neuübersetzung (Re-translation)",
    publish: "Version erstellen",
    reject: "Ablehnen",
  },
]) {
  test(`scoped editor publishes a Re-translation from Inbox after scope restoration in ${labels.language}`, async ({
    page,
    browser,
    baseURL,
  }) => {
    test.setTimeout(60000);
    if (!baseURL) throw new Error("Missing Re-translation fixture URL");
    const headers = { origin: baseURL };
    const adminContext = await browser.newContext({ baseURL });
    try {
      const admin = await adminContext.newPage();
      await admin.goto("/auth/login");
      await admin.getByRole("link", { name: "Test administrator" }).click();

      const scope = "zone:fixture-zone";
      const grant = async (role: "editor" | "viewer") => {
        const response = await admin.request.put("/api/access/assignments", {
          headers,
          data: {
            scope,
            role,
            kind: "user",
            principalId: "00000000-0000-4000-8000-000000000079",
          },
        });
        expect(response.status(), await response.text()).toBe(204);
      };
      await grant("editor");
      await page.goto("/auth/login");
      await page.getByRole("link", { name: "Test guest" }).click();
      const getSession = async () => {
        const response = await page.request.get("/api/session");
        expect(response.ok()).toBe(true);
        return (await response.json()) as {
          status: string;
          role: string;
          grants: { scope: string; role: string }[];
        };
      };
      const session = await getSession();
      expect(session).toMatchObject({
        status: "signed-in",
        role: "editor",
      });
      expect(session.grants).toEqual([{ scope, role: "editor" }]);
      if (labels.language === "DE")
        await page.getByRole("button", { name: "Deutsch" }).click();

      const getInbox = async () => {
        const response = await page.request.get("/api/me/inbox");
        expect(response.ok()).toBe(true);
        return (await response.json()) as Proposal[];
      };
      await expect
        .poll(
          async () => {
            expect(
              (await admin.request.post("/fixture/retranslation-worker")).ok(),
            ).toBe(true);
            return (await getInbox()).find(
              (entry) => entry.kind === "proposalCommit",
            );
          },
          { timeout: 20000 },
        )
        .toMatchObject({
          id: expect.any(String),
          revision: expect.any(Number),
          kind: "proposalCommit",
        });
      const proposal = (await getInbox()).find(
        (entry) => entry.kind === "proposalCommit",
      );
      if (!proposal) throw new Error("Missing scoped Re-translation proposal");
      const reviews = await page.request.get("/api/change-sets/reviews");
      expect(reviews.ok()).toBe(true);
      const capability = (
        (await reviews.json()) as {
          id: string;
          proposalCommit?: { description: string; token: string };
        }[]
      ).find((entry) => entry.id === proposal.id)?.proposalCommit;
      if (!capability) throw new Error("Missing scoped publication capability");

      const claimRequests: string[] = [];
      page.on("request", (request) => {
        const path = new URL(request.url()).pathname;
        if (request.method() === "POST" && path.endsWith("/claim"))
          claimRequests.push(path);
      });
      const bell = page.getByRole("link", {
        name: labels.waiting,
        exact: true,
      });
      await bell.click();
      const entry = page
        .getByRole("region", { name: labels.heading })
        .getByRole("listitem")
        .filter({ hasText: labels.title });
      const openReview = () =>
        entry.getByRole("button", { name: "Review", exact: true }).click();
      await openReview();
      const review = page.getByRole("dialog", { name: "Review", exact: true });
      await review
        .locator("summary")
        .filter({ hasText: "nsg" })
        .first()
        .click();
      await expect(review).toContainText("historical-deny-all-in");
      await expect(review).toContainText("nsgfw-denyall-in");
      await expect(
        review.getByRole("button", { name: labels.reject, exact: true }),
      ).toHaveCount(0);
      const publish = review.getByRole("button", {
        name: labels.publish,
        exact: true,
      });
      await expect(publish).toBeEnabled();

      await grant("viewer");
      expect((await getSession()).grants).toEqual([{ scope, role: "viewer" }]);
      const denied = await page.request.post("/api/versions", {
        headers,
        data: {
          setId: proposal.id,
          revision: proposal.revision,
          ...capability,
        },
      });
      expect(denied.status(), await denied.text()).toBe(403);
      expect(await getInbox()).not.toContainEqual(proposal);
      const empty = page.getByRole("link", { name: labels.empty, exact: true });
      await expect(empty).toBeVisible({ timeout: 10000 });
      await expect(review).toHaveCount(0);

      await grant("editor");
      await page.reload();
      await expect(bell).toBeVisible();
      await openReview();
      const [publication] = await Promise.all([
        page.waitForResponse(
          (response) =>
            response.url().endsWith("/api/versions") &&
            response.request().method() === "POST",
        ),
        publish.click(),
      ]);
      expect(publication.status()).toBe(201);
      expect(publication.request().postDataJSON()).toEqual({
        setId: proposal.id,
        revision: proposal.revision,
        ...capability,
      });
      await expect(entry).toHaveCount(0);
      await expect(empty).toBeVisible();
      expect(claimRequests).toEqual([]);
      const version = await admin.request.get("/api/versions/1/export");
      expect(version.ok()).toBe(true);
      expect(await version.json()).toMatchObject({
        commit: { actor: "Test guest", setId: proposal.id },
      });
    } finally {
      await adminContext.close();
    }
  });
}
