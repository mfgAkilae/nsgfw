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
