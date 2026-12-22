import { expect, test as base, type Page } from "@playwright/test";
const baseURL =
  "http://127.0.0.1:" + (process.env.POLICY_FIXTURE_PORT ?? "18106");
const test = base.extend<{ editor: Page }>({
  editor: async ({ browser }, use) => {
    const context = await browser.newContext({ baseURL });
    await use(await context.newPage());
    await context.close();
  },
});
test.use({ baseURL });
test("shows the Azure assignment, effective Deny and reason in Review", async ({
  page,
}) => {
  await page.goto("/auth/login");
  await page.getByRole("link", { name: "Test Rule editor" }).click();
  await openPolicyReview(page);
  const review = page.getByRole("dialog", { name: "Review" });
  const response = page.waitForResponse((r) =>
    r.url().endsWith("/policy-check"),
  );
  await review.getByRole("button", { name: "Check Azure Policy" }).click();
  const checked = await response;
  expect(checked.status()).toBe(200);
  expect(checked.headers()["cache-control"]).toBe("no-store");
  const payload = (await checked.json()) as {
    blocked: boolean;
    findings: unknown[];
  };
  expect(payload).toMatchObject({
    blocked: true,
    findings: [
      {
        effect: "Deny",
        displayName: "Subnet guardrail",
        reason: "Management access requires an exception.",
      },
    ],
  });
  const origin = new URL(checked.url()).origin;
  const current = (await (
    await page.request.get("/api/change-sets/current/preview")
  ).json()) as { setId: string; revision: number; token: string };
  const commit = await page.request.post("/api/versions", {
    headers: { origin },
    data: {
      setId: current.setId,
      revision: current.revision,
      token: current.token,
      description: "Check policy gate",
    },
  });
  expect(commit.status()).toBe(409);
  expect(await commit.json()).toMatchObject({ reason: "precheckFailed" });
  const stale = new URL(checked.url());
  stale.pathname = stale.pathname.replace(
    /\/\d+\/policy-check$/,
    "/2147483647/policy-check",
  );
  const expiredRevision = await page.request.post(stale.href, {
    headers: { origin: stale.origin },
  });
  expect(expiredRevision.status()).toBe(409);
  expect(
    (
      await page.request.post(checked.url(), {
        headers: { origin: "http://untrusted.invalid" },
      })
    ).status(),
  ).toBe(403);
  await expect(review).toContainText("Azure Policy blocks this Commit.");
  await expect(review).toContainText("Deny · Subnet guardrail");
  await expect(review).toContainText(
    "Management access requires an exception.",
  );
  await review.getByRole("button", { name: "Waive…" }).click();
  const waiver = page.locator(
    'dialog[aria-labelledby="precheck-waiver-title"]',
  );
  await expect(waiver).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(waiver).toHaveCount(0);
  await expect(review).toContainText("Deny · Subnet guardrail");
});

async function openPolicyReview(page: Page) {
  await page.getByRole("link", { name: "Zones", exact: true }).click();
  await page.getByRole("button", { name: "Candidates", exact: true }).click();
  await page.getByRole("button", { name: "blue", exact: true }).click();
  const form = page.getByRole("dialog");
  await form.getByLabel("Zone name", { exact: true }).fill("Policy check");
  await form.getByRole("button", { name: "Add Zone to Change set" }).click();
  await expect(form).toHaveCount(0);
  await page.getByRole("button", { name: "Review", exact: true }).click();
}

test("shows scoped Policy evidence to the selected co-editor and withdraws access on removal", async ({
  page,
  editor,
}) => {
  await page.goto("/auth/login");
  await page.getByRole("link", { name: "Test administrator" }).click();
  await expect(
    page.getByRole("link", { name: "Zones", exact: true }),
  ).toBeVisible();
  const origin = new URL(page.url()).origin;
  const [group] = (await (
    await page.request.get("/api/access/principals?kind=group&q=Network")
  ).json()) as { id: string }[];
  if (!group) throw new Error("Missing local editor group");
  const grant = await page.request.put("/api/access/assignments", {
    headers: { origin },
    data: {
      scope: "environment:aaa00000-0000-4000-8000-000000000001",
      principalId: group.id,
      kind: "group",
      role: "editor",
    },
  });
  expect(grant.status()).toBe(204);
  await editor.goto("/auth/login");
  await editor.getByRole("link", { name: "Scoped viewer" }).click();
  await expect(
    editor.getByRole("link", { name: "Zones", exact: true }),
  ).toBeVisible();
  const { authorId } = (await (
    await editor.request.get("/api/rule-base")
  ).json()) as { authorId: string };
  await openPolicyReview(page);
  const { setId, revision } = (await (
    await page.request.get("/api/change-sets/current/preview")
  ).json()) as { setId: string; revision: number };
  const url =
    "/api/change-sets/" +
    setId +
    "/previews/" +
    String(revision) +
    "/policy-check";
  expect(
    (await editor.request.post(url, { headers: { origin } })).status(),
  ).toBe(404);
  const selection = async (p: Page) =>
    (
      (await (await p.request.get("/api/change-sets")).json()) as {
        token: string;
      }
    ).token;
  const member = "/api/change-sets/" + setId + "/co-editors/" + authorId;
  expect(
    (
      await page.request.put(member, {
        headers: { origin },
        data: { token: await selection(page) },
      })
    ).status(),
  ).toBe(204);
  expect(
    (
      await editor.request.put("/api/change-sets/" + setId + "/current", {
        headers: { origin },
        data: { token: await selection(editor) },
      })
    ).status(),
  ).toBe(204);
  await test.step("Check Azure Policy as the selected co-editor", async () => {
    await editor.reload();
    await editor.getByRole("button", { name: "Review", exact: true }).click();
    const review = editor.getByRole("dialog", { name: "Review" });
    const check = review.getByRole("button", { name: "Check Azure Policy" });
    await expect(check).toBeEnabled();
    const policyUrl = new URL(url, origin).href;
    const [submitted] = await Promise.all([
      editor.waitForRequest(
        (r) => r.method() === "POST" && r.url() === policyUrl,
      ),
      check.click(),
    ]);
    const response = await submitted.response();
    if (!response)
      throw new Error(
        "Co-editor Policy check received no response: " +
          (submitted.failure()?.errorText ?? policyUrl),
      );
    expect(response.status()).toBe(200);
    const result = (await response.json()) as {
      findings: { effect: string; resourceId: string }[];
    };
    expect(result.findings).toEqual([
      {
        effect: "Deny",
        resourceId: expect.stringMatching(
          /networkSecurityGroups\/nsg-blue$/i,
        ) as unknown,
      },
    ]);
    await expect(review).toContainText("Azure Policy blocks this Commit.");
    await expect(review).not.toContainText("Subnet guardrail");
    await expect(review).not.toContainText(
      "Management access requires an exception.",
    );
  });
  expect(
    (
      await page.request.delete(member, {
        headers: { origin },
        data: { token: await selection(page) },
      })
    ).status(),
  ).toBe(204);
  const removed = await editor.request.post(url, { headers: { origin } });
  expect(removed.status()).toBe(404);
  expect(await removed.text()).toBe("");
  const owned = await page.request.post(url, { headers: { origin } });
  expect(owned.status()).toBe(200);
  expect(await owned.text()).toContain("Subnet guardrail");
});

// Runs last in this file: the Commit onboards the shared "blue" candidate.
test("waives a deny Policy finding in Review with a reason and commits the Change set", async ({
  page,
}) => {
  await page.goto("/auth/login");
  await page.getByRole("link", { name: "Test Rule editor" }).click();
  await openPolicyReview(page);
  const review = page.getByRole("dialog", { name: "Review" });
  // Azure can report one evaluation twice; the waiver names its key once.
  const twice = async (route: import("@playwright/test").Route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { findings: unknown[] };
    await route.fulfill({
      response,
      json: { ...body, findings: [...body.findings, ...body.findings] },
    });
  };
  await page.route("**/policy-check", twice);
  await review.getByRole("button", { name: "Check Azure Policy" }).click();
  await expect(review).toContainText("Azure Policy blocks this Commit.");
  await page.unroute("**/policy-check", twice);
  await expect(review.getByRole("button", { name: "Waive…" })).toHaveCount(1);
  await review.getByRole("button", { name: "Waive…" }).click();
  const waiver = page.getByRole("dialog", { name: "Pre-check waiver" });
  await expect(
    waiver.getByRole("listitem").filter({ hasText: "Subnet guardrail" }),
  ).toHaveCount(2);
  await expect(waiver).toContainText("Deny · Subnet guardrail");
  await expect(waiver).toContainText(
    "Management access requires an exception.",
  );
  await expect(waiver).toContainText(/networkSecurityGroups\/nsg-blue/i);
  await expect(waiver).toContainText(
    "The tool then sends the write, and Azure decides",
  );
  const grant = waiver.getByRole("button", { name: "Grant waiver" });
  await expect(grant).toBeDisabled();
  await waiver.getByLabel("Waiver reason").fill("   ");
  await expect(grant).toBeDisabled();
  await waiver
    .getByLabel("Waiver reason")
    .fill("Exception EX-116 covers the management subnet");
  // A refused grant names the missing admin role instead of a generic failure.
  const refuse = (route: import("@playwright/test").Route) =>
    route.request().method() === "POST"
      ? route.fulfill({
          status: 403,
          contentType: "application/json",
          body: JSON.stringify({ reason: "adminRequired" }),
        })
      : route.continue();
  await page.route("**/precheck-waivers", refuse);
  await grant.click();
  await expect(waiver.getByRole("alert")).toHaveText(
    "Only an admin of an Affected Zone of this Change set can grant or withdraw a Pre-check waiver.",
  );
  await page.unroute("**/precheck-waivers", refuse);
  const granted = page.waitForResponse(
    (r) =>
      r.request().method() === "POST" && r.url().endsWith("/precheck-waivers"),
  );
  await grant.click();
  const response = await granted;
  expect(response.status()).toBe(201);
  const { keys } = response.request().postDataJSON() as { keys: string[] };
  expect(keys).toHaveLength(1);
  await expect(waiver).toHaveCount(0);
  await expect(review.getByRole("status")).toHaveText(
    "Every deny finding has a Pre-check waiver. Azure decides on the write.",
  );
  await expect(review).toContainText(
    "Waived by Test administrator · Exception EX-116 covers the management subnet",
  );
  await expect(
    review.getByRole("list", { name: "Pre-check waivers" }),
  ).toBeVisible();
  await review.getByRole("button", { name: "Close Review" }).click();

  await page.getByRole("button", { name: "Deutsch" }).click();
  await page.getByRole("button", { name: "Review", exact: true }).click();
  const german = page.getByRole("dialog", { name: "Review" });
  await expect(
    german.getByRole("heading", { name: "Pre-Check Waivers" }),
  ).toBeVisible();
  await expect(german).toContainText(
    "Waiver von Test administrator · Exception EX-116 covers the management subnet",
  );
  // Withdraw appears once the check confirms the admin may waive.
  const withdrawWaiver = german.getByRole("button", {
    name: "Waiver zurückziehen",
  });
  await expect(withdrawWaiver).toHaveCount(0);
  await german.getByRole("button", { name: "Azure Policy prüfen" }).click();
  await expect(withdrawWaiver).toBeVisible();
  await german.getByRole("button", { name: "Review schließen" }).click();

  await page.getByRole("button", { name: "Commit", exact: true }).click();
  const commit = page.getByRole("dialog", { name: "Change set committen" });
  await expect(
    commit.getByRole("heading", { name: "Gültige Pre-Check Waivers" }),
  ).toBeVisible();
  await expect(commit).toContainText(
    "Waiver von Test administrator · Exception EX-116 covers the management subnet",
  );
  await commit
    .getByRole("textbox", { name: "Beschreibung", exact: true })
    .fill("Onboard blue with a Pre-check waiver");
  const published = page.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().endsWith("/api/versions"),
  );
  await commit.getByRole("button", { name: "Version erstellen" }).click();
  expect((await published).status()).toBe(201);
  await expect(page).toHaveURL(/#\/versions$/);
  await expect(
    page.getByRole("row").filter({
      hasText: "Onboard blue with a Pre-check waiver",
    }),
  ).toContainText("V1");
});
