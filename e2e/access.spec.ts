import { expect, test } from "@playwright/test";
import type { Assignment } from "../packages/model/dist/access.js";

const origin =
  "http://127.0.0.1:" + (process.env.NSGFW_ACCESS_TEST_PORT ?? "18082");
test.use({ baseURL: origin });
test("an admin assigns a scoped viewer group and the viewer reads the console in English and German", async ({
  page,
  browser,
}) => {
  await page.goto("/auth/login");
  await page.getByRole("link", { name: "Access administrator" }).click();
  await page.goto("/#/admin/access");
  await page.getByRole("button", { name: "Deutsch" }).click();
  await page.getByRole("link", { name: "Zustand" }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "auth_time" }),
  ).toBeVisible();
  await page.getByRole("link", { name: "Zugriff", exact: true }).click();
  await page
    .getByRole("button", { name: "App networks (0)", exact: true })
    .click();
  await page.getByLabel("Object-Typ").selectOption("group");
  await page.getByLabel("In Entra nach Namen suchen").fill("Network");
  await page.getByRole("button", { name: /Network readers ·/ }).click();
  await page
    .getByRole("button", { name: "Rolle zuweisen", exact: true })
    .click();
  const dialog = page.getByRole("dialog", { name: "Anmeldung bestätigen" });
  await expect(dialog).toContainText("App networks");
  await expect(dialog).toContainText("Gruppe");
  await dialog.getByRole("button", { name: "Abbrechen" }).click();
  await expect(page.getByText("Keine Zuweisungen")).toBeVisible();
  await page
    .getByRole("button", { name: "Rolle zuweisen", exact: true })
    .click();
  const popupEvent = page.context().waitForEvent("page");
  await dialog.getByRole("button", { name: "Mit Microsoft anmelden" }).click();
  const popup = await popupEvent;
  await popup.getByRole("link", { name: "Access administrator" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText(/Hier zugewiesen/)).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "App networks" }),
  ).toBeVisible();
  const viewer = await browser.newContext({ baseURL: origin });
  try {
    const console = await viewer.newPage();
    await console.goto("/auth/login");
    await console.getByRole("link", { name: "Scoped viewer" }).click();
    await expect(console.getByText(/Viewer · Read only/)).toBeVisible();
    await expect(
      console.getByRole("searchbox", { name: "Search Rules" }),
    ).toBeVisible();
    await expect(console.getByRole("button", { name: "New Rule" })).toHaveCount(
      0,
    );
    await expect(console.getByRole("checkbox")).toHaveCount(0);
    await console.goto("/#/admin/instance");
    const adminNav = console.getByRole("navigation", {
      name: "Admin",
      exact: true,
    });
    await expect(adminNav.getByRole("link")).toHaveText([
      "Audit log",
      "Health",
    ]);
    await expect(
      console.getByRole("heading", { name: "Audit log", exact: true }),
    ).toBeVisible();
    await adminNav.getByRole("link", { name: "Health" }).click();
    await expect(
      console.locator(".health-strip").getByText("Azure permissions"),
    ).toBeVisible();
    await expect(
      console.locator(".health-strip").getByText("Background jobs"),
    ).toHaveCount(0);
    await expect(
      console.getByRole("region", { name: "Audit chain" }),
    ).toHaveCount(0);
    await console.getByRole("link", { name: "Zones", exact: true }).click();
    await expect(
      console.getByRole("heading", { name: "App networks" }),
    ).toBeVisible();
    await expect(
      console.getByRole("button", { name: "Candidates" }),
    ).toHaveCount(0);
    const access = (await (await page.request.get("/api/access")).json()) as {
      assignments: Assignment[];
    };
    const group = access.assignments.find(
      (a) => a.role === "viewer" && a.kind === "group",
    );
    if (!group) throw new Error("Missing test group assignment");
    const setRole = (role: "editor" | "viewer") =>
      page.request.put("/api/access/assignments", {
        headers: { origin },
        data: {
          kind: group.kind,
          principalId: group.principalId,
          scope: group.scope,
          role,
        },
      });
    expect((await setRole("editor")).status()).toBe(204);
    await console.getByRole("button", { name: "Use dark mode" }).click();
    await expect(
      console.getByRole("button", { name: "Candidates" }),
    ).toBeVisible();
    await console.goto("/#/rules");
    await console.getByRole("button", { name: "New Rule" }).click();
    const editor = console.getByRole("dialog");
    const rowName = "Access role transition";
    await editor.getByLabel("Name", { exact: true }).fill(rowName);
    await editor
      .getByLabel("Source", { exact: true })
      .selectOption("fixture-zone");
    await editor
      .getByLabel("Destination", { exact: true })
      .selectOption("builtin:any-address");
    await editor.getByRole("button", { name: "Add Rule" }).click();
    await expect(console.getByText(rowName, { exact: true })).toBeVisible();
    expect((await setRole("viewer")).status()).toBe(204);
    await console.getByRole("button", { name: "Use light mode" }).click();
    await expect(console.getByText(/Viewer · Read only/)).toBeVisible();
    await expect(console.getByRole("button", { name: "New Rule" })).toHaveCount(
      0,
    );
    const overlapRequests: string[] = [];
    console.on("request", (request) => {
      if (request.url().includes("/change-sets/overlap"))
        overlapRequests.push(request.url());
    });
    await console.getByText(rowName, { exact: true }).click();
    await expect(console.locator(".draft-bar")).toHaveCount(0);
    await expect(
      console.getByRole("button", { name: "Resolve conflicts" }),
    ).toHaveCount(0);
    expect(overlapRequests).toEqual([]);
    await console.getByRole("button", { name: "Deutsch" }).click();
    await expect(console.getByText(/Leser · Nur lesen/)).toBeVisible();
    await console.goto("/#/versions");
    await expect(
      console
        .getByRole("cell", { name: "V0" })
        .or(console.getByRole("rowheader", { name: "V0" })),
    ).toBeVisible();
    await expect(console.locator("a[download]")).toHaveCount(0);
    await expect(
      console.getByRole("columnheader", { name: "Aktionen" }),
    ).toHaveCount(0);
    await console.goto("/#/objects");
    await expect(console.getByRole("table")).toBeVisible();
    await expect(
      console.getByRole("button", { name: "Neues Object" }),
    ).toHaveCount(0);
    await page.getByRole("button", { name: "Entfernen" }).click();
    await expect(page.getByText("Keine Zuweisungen")).toBeVisible();
    await page.getByRole("link", { name: "Zustand" }).click();
    await expect(
      page.getByRole("status").filter({ hasText: "gültigen Anmeldezeitpunkt" }),
    ).toBeVisible();
    await console.reload();
    await expect(
      console.getByText("access@example.test", { exact: true }),
    ).toBeVisible();
  } finally {
    await viewer.close();
  }
});
