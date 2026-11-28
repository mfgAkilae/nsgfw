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
