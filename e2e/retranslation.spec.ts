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

test("asks to confirm a touched Terraform root module before the manual Commit of a Re-translation", async ({
  page,
  baseURL,
}) => {
  test.setTimeout(60000);
  if (!baseURL) throw new Error("Missing Re-translation fixture URL");
  await page.goto("/auth/login");
  await page.getByRole("link", { name: "Test administrator" }).click();
  await expect
    .poll(
      async () => {
        expect(
          (await page.request.post("/fixture/retranslation-worker")).ok(),
        ).toBe(true);
        const inbox = await page.request.get("/api/me/inbox");
        return ((await inbox.json()) as Proposal[]).find(
          (entry) => entry.kind === "proposalCommit",
        );
      },
      { timeout: 20000 },
    )
    .toMatchObject({ kind: "proposalCommit" });

  // The fixture Environment is ARM; the browser sees a Terraform root module.
  const root = {
    environmentId: "00000000-0000-4000-8000-0000000000aa",
    environmentName: "Production",
    root: ".",
    path: "nsgfw.contract.json",
    reviewed: "b".repeat(64),
    handEdit: false,
    drift: 1,
    open: true,
  };
  await page.route("**/previews/*/terraform", (route) =>
    route.fulfill({ json: [root] }),
  );
  const commits: unknown[] = [];
  await page.route("**/api/versions", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    commits.push(route.request().postDataJSON());
    // The first Commit meets findings that changed since the review read them.
    if (commits.length === 1)
      return route.fulfill({
        status: 409,
        json: { reason: "terraformConfirmationRequired" },
      });
    return route.continue();
  });
  await page.goto("/");
  await page.getByRole("link", { name: /^Inbox \(\d+ waiting\)$/ }).click();
  const entry = page
    .getByRole("region", { name: "Waiting for you" })
    .getByRole("listitem")
    .filter({ hasText: "Re-translation" });
  await entry.getByRole("button", { name: "Review", exact: true }).click();
  const review = page.getByRole("dialog", { name: "Review", exact: true });
  await expect(review.getByRole("region", { name: "Terraform" })).toContainText(
    "The apply overwrites the Drift on 1 resource in the root module of nsgfw.contract.json.",
  );
  const publish = review.getByRole("button", {
    name: "Create Version",
    exact: true,
  });
  await expect(publish).toBeDisabled();
  const confirm = review.getByLabel(
    "I confirm this for nsgfw.contract.json in Production.",
  );
  await confirm.check();
  await expect(publish).toBeEnabled();
  await publish.click();
  await expect(
    review.getByText(
      "The hand edits or Drift in a touched Terraform root module changed. Review them and confirm again.",
    ),
  ).toBeVisible();
  await expect(confirm).not.toBeChecked();
  await expect(publish).toBeDisabled();
  await confirm.check();
  await publish.click();
  await expect(entry).toHaveCount(0);
  const confirmation = [
    { environmentId: root.environmentId, root: ".", reviewed: root.reviewed },
  ];
  expect(commits).toEqual([
    expect.objectContaining({ terraformConfirmations: confirmation }),
    expect.objectContaining({ terraformConfirmations: confirmation }),
  ]);
});
