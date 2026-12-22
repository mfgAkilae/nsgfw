import { expect, test } from "@playwright/test";

test.use({ baseURL: "http://127.0.0.1:18082" });

test("an administrator signs in and their console preferences survive a fresh browser session", async ({
  page,
  browser,
}) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Test administrator" }).click();
  await expect(page.getByRole("heading", { name: "Rule base" })).toBeVisible();
  const cookies = await page.context().cookies();
  expect(
    cookies.map(({ httpOnly, secure, sameSite }) => ({
      httpOnly,
      secure,
      sameSite,
    })),
  ).toEqual([{ httpOnly: true, secure: true, sameSite: "Lax" }]);
  await page.getByRole("button", { name: "Use dark mode" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.getByRole("button", { name: "Deutsch" }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "de");
  await page.getByRole("button", { name: "Abmelden" }).click();
  await expect(
    page.getByRole("heading", { name: "nsgfw", exact: true }),
  ).toBeVisible();
  const response = await page.request.get("/api/session");
  expect(await response.json()).toMatchObject({ status: "signed-out" });

  const fresh = await browser.newContext({ baseURL: "http://127.0.0.1:18082" });
  try {
    const next = await fresh.newPage();
    await next.goto("/");
    await next.getByRole("link", { name: "Sign in with Microsoft" }).click();
    await next.getByRole("link", { name: "Test administrator" }).click();
    await expect(next.locator("html")).toHaveAttribute("lang", "de");
    await expect(next.locator("html")).toHaveAttribute("data-theme", "dark");
    await expect(next.getByRole("button", { name: "Abmelden" })).toBeVisible();
  } finally {
    await fresh.close();
  }
});

test("a signed-in person without a Role sees their access contact", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Test guest" }).click();
  await expect(
    page.getByRole("heading", { name: "Access required" }),
  ).toBeVisible();
  await expect(
    page.getByText("access@example.test", { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("heading", { name: "Rule base" })).toHaveCount(0);
  await page.goto("/#/admin/environments");
  await expect(
    page.getByRole("heading", { name: "Access required" }),
  ).toBeVisible();
  expect((await page.request.get("/api/environments")).status()).toBe(403);
});

test("one failed Session poll keeps unsaved input, and a lost access closes the console", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Test Rule editor" }).click();
  await page.getByRole("button", { name: "New Rule" }).click();
  const name = page.getByRole("dialog").getByLabel("Name", { exact: true });
  await name.fill("Typed Rule");
  const poll = async (status?: number) => {
    if (status)
      await page.route("**/api/session", (route) => route.fulfill({ status }), {
        times: 1,
      });
    const [response] = await Promise.all([
      page.waitForResponse("**/api/session"),
      // The Session is also read when the tab becomes visible again.
      page.evaluate(() => {
        window.dispatchEvent(new Event("visibilitychange"));
      }),
    ]);
    expect(response.status()).toBe(status ?? 200);
  };
  await poll(503);
  await poll();
  await expect(name).toHaveValue("Typed Rule");
  await poll(401);
  await expect(name).toHaveCount(0);
  const unavailable = page.getByText(
    "The console could not load your session.",
  );
  await expect(unavailable).toBeVisible();
  await page.getByRole("button", { name: "Try again" }).click();
  // A sign-out leaves no console, even if the Session cannot be read after it.
  const signOut = page.getByRole("button", { name: "Sign out" });
  await expect(signOut).toBeVisible();
  await page.route("**/api/session", (route) => route.fulfill({ status: 503 }));
  await signOut.click();
  await expect(unavailable).toBeVisible();
  await expect(signOut).toHaveCount(0);
});
