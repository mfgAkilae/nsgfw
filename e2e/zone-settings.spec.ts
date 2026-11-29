import { spawn } from "node:child_process";
import { once } from "node:events";
import { test as browserTest, expect } from "@playwright/test";
import {
  evaluateFlow,
  type EvaluationRow,
} from "../packages/engine/dist/index.js";
import type { ZoneSettings } from "../packages/model/dist/index.js";

// Each flow commits a global Version. Start its own migrated PostgreSQL schema
// and local identity server so that either language also runs independently.
const test = browserTest.extend({
  baseURL: async ({ playwright }, use, info) => {
    const port =
      Number(process.env.SETTINGS_PORT ?? 18102) + 2 * info.parallelIndex;
    const baseURL = "http://127.0.0.1:" + String(port);
    const server = spawn(
      process.execPath,
      [
        "e2e/identity-server.ts",
        "--settings",
        ...(info.title.startsWith("uses observed flows")
          ? ["--flow-helpers"]
          : []),
      ],
      {
        env: { ...process.env, SETTINGS_PORT: String(port) },
        stdio: ["ignore", "ignore", "inherit"],
      },
    );
    const stopped = once(server, "exit");
    const probe = await playwright.request.newContext({ baseURL });
    try {
      await expect
        .poll(async () => {
          if (server.exitCode !== null)
            throw new Error("Settings fixture exited");
          return (
            await probe.get("/api/session").catch(() => undefined)
          )?.status();
        })
        .toBe(200);
      await use(baseURL);
    } finally {
      await probe.dispose();
      server.kill("SIGTERM");
      await stopped;
    }
  },
});
for (const language of ["en", "de"] as const) {
  test(
    "reviews and commits private Zone and Instance settings in " + language,
    async ({ page }) => {
      const german = language === "de",
        target = german ? "remote" : "fixture-zone",
        name = german ? "Production" : "App subnet";
      const other = german ? "App subnet" : "Production";
      const extra = german ? "10.0.0.42/32" : "10.29.0.42/32";
      const internal = ["10.0.0.0/8", german ? "fd12::/16" : "fd34::/16"];
      const settings = german ? "Einstellungen" : "Settings";
      const extraPrefixes = german ? "Zusätzliche Präfixe" : "Extra prefixes";
      const addressSpace = german
        ? "Interner Adressraum"
        : "Internal address space";
      await page.goto("/");
      await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
      await page.getByRole("link", { name: "Test Rule editor" }).click();
      await page.getByRole("link", { name: "Zones", exact: true }).click();
      if (german)
        await page
          .getByRole("button", { name: "Deutsch", exact: true })
          .click();
      await page.getByRole("link", { name, exact: true }).click();
      await page.getByRole("tab", { name: settings }).click();
      await expect(page).toHaveURL(
        new RegExp("#/zones/" + target + "/settings$"),
      );
      const save = page.getByRole("button", {
        name: german ? "Im Change set speichern" : "Save to Change set",
      });
      await page.getByRole("radio", { name: /strict/i }).check();
      await page
        .getByRole("switch", {
          name: german ? "Outbound zum Internet" : "Outbound to Internet",
        })
        .uncheck();
      await page.getByRole("textbox", { name: extraPrefixes }).fill(extra);
      await save.click();
      await expect(page.getByRole("note")).toContainText(other);
      await expect(page.getByRole("note")).toContainText(extra);
      await page.reload();
      await expect(
        page.getByRole("textbox", { name: extraPrefixes }),
      ).toHaveValue(extra);
      await expect(page.getByRole("radio", { name: /strict/i })).toBeChecked();
      await expect(
        page.getByRole("switch", {
          name: german ? "Outbound zum Internet" : "Outbound to Internet",
        }),
      ).not.toBeChecked();
      await page.getByRole("link", { name: "Admin", exact: true }).click();
      const admin = page.getByRole("navigation", {
        name: "Admin",
        exact: true,
      });
      await admin
        .getByRole("link", {
          name: german ? "Einrichtung" : "Setup",
          exact: true,
        })
        .click();
      await expect(
        page.getByRole("heading", {
          name: german ? "Einrichtung" : "Setup",
          exact: true,
        }),
      ).toBeVisible();
      await admin
        .getByRole("link", {
          name: "Instance",
          exact: true,
        })
        .click();
      await expect(
        page.getByRole("heading", {
          name: "Instance",
          exact: true,
        }),
      ).toBeVisible();
      await admin
        .getByRole("link", {
          name: german ? "Tool Paths" : "Tool paths",
          exact: true,
        })
        .click();
      await expect(page).toHaveURL(/#\/admin\/tool-paths$/);
      await admin.getByRole("link", { name: addressSpace }).click();
      await page
        .getByRole("textbox", { name: addressSpace })
        .fill(internal.join("\n"));
      await save.click();
      await expect(
        page.getByText(german ? "In deinem Change set" : "In your Change set", {
          exact: true,
        }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Review", exact: true }).click();
      const review = page.getByRole("dialog");
      await expect(
        review.getByRole("listitem").filter({ hasText: name + " " + target }),
      ).toBeVisible();
      await expect(
        review
          .getByRole("listitem")
          .filter({ hasText: "Internal address space" }),
      ).toBeVisible();
      await review
        .getByRole("button", {
          name: german ? "Review schließen" : "Close Review",
          exact: true,
        })
        .click();
      await page.getByRole("button", { name: "Commit", exact: true }).click();
      const commit = page.getByRole("dialog");
      await commit
        .getByLabel(german ? "Beschreibung" : "Description")
        .fill("Settings " + language);
      await commit
        .getByRole("button", {
          name: german ? "Version erstellen" : "Create Version",
        })
        .click();
      await expect(page).toHaveURL(/#\/versions$/);
      const zone = await page.request.get("/api/zones/" + target + "/settings");
      const space = await page.request.get(
        "/api/instance/internal-address-space",
      );
      expect((await zone.json()) as { committed: ZoneSettings }).toMatchObject({
        committed: {
          egressPosture: "strict",
          extraPrefixes: [extra],
          inheritedDefaults: { outboundToInternet: false },
        },
      });
      expect((await space.json()) as { committed: string[] }).toMatchObject({
        committed: internal,
      });
    },
  );
}

for (const language of ["en", "de"] as const) {
  test(
    "uses observed flows to tighten a Zone in " + language,
    async ({ page }) => {
      const german = language === "de";
      await page.goto("/");
      await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
      await page.getByRole("link", { name: "Test Rule editor" }).click();
      await page.getByRole("link", { name: "Zones", exact: true }).click();
      if (german)
        await page
          .getByRole("button", { name: "Deutsch", exact: true })
          .click();
      await page.getByRole("link", { name: "App subnet", exact: true }).click();
      await page.getByRole("tab", { name: "Flows" }).click();
      const newRule = german ? "Neue Rule" : "New Rule";
      await page
        .getByRole("row")
        .filter({ hasText: "203.0.113.5" })
        .getByRole("button", { name: newRule })
        .click();
      const dialog = page.getByRole("dialog");
      const name = dialog.getByRole("textbox").first();
      await expect(name).toHaveValue("Allow TCP 8443");
      expect(
        await name.evaluate((el) => {
          const input = el as HTMLInputElement;
          return [input.selectionStart, input.selectionEnd];
        }),
      ).toEqual([0, "Allow TCP 8443".length]);
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await page
        .getByRole("tab", { name: german ? "Einstellungen" : "Settings" })
        .click();
      await page.getByRole("radio", { name: /strict/i }).check();
      await expect(page.getByText(/10.29.0.42/)).toBeVisible();
      await expect(page.getByText(/10.0.2.7/)).toHaveCount(0);
      await page
        .getByRole("switch", {
          name: german
            ? "Outbound zu VirtualNetwork"
            : "Outbound to VirtualNetwork",
        })
        .uncheck();
      await expect(page.getByText(/10.0.2.7/)).toBeVisible();
      await page
        .getByRole("switch", {
          name: german ? "Outbound zum Internet" : "Outbound to Internet",
        })
        .uncheck();
      await expect(page.getByText(/203.0.113.17/)).toBeVisible();
      await expect(
        page.getByText(
          german ? /ließ sich nicht auswerten/ : /could not be evaluated/,
        ),
      ).toBeVisible();
      await page
        .getByRole("listitem")
        .filter({ hasText: "10.29.0.42" })
        .getByRole("button", { name: newRule })
        .click();
      await expect(dialog).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect(page.getByRole("radio", { name: /strict/i })).toBeChecked();
      await expect(page.getByText(/10.29.0.42/)).toHaveCount(0);
      await page
        .getByRole("button", {
          name: german ? "Im Change set speichern" : "Save to Change set",
        })
        .click();
      await expect(
        page.getByText(german ? "In deinem Change set" : "In your Change set", {
          exact: true,
        }),
      ).toBeVisible();
      const response = await page.request.get(
        "/api/zones/fixture-zone/settings",
      );
      expect((await response.json()) as { value: ZoneSettings }).toMatchObject({
        value: {
          egressPosture: "strict",
          inheritedDefaults: {
            outboundToVirtualNetwork: false,
            outboundToInternet: false,
          },
        },
      });
      await page.getByRole("button", { name: "Commit", exact: true }).click();
      await dialog
        .getByLabel(german ? "Beschreibung" : "Description")
        .fill("Flow evidence " + language);
      await dialog
        .getByRole("button", {
          name: german ? "Version erstellen" : "Create Version",
        })
        .click();
      await expect(page).toHaveURL(/#\/versions$/);
      const rules = await page.request.get("/api/zones/fixture-zone/rules");
      const { zone, directions } = (await rules.json()) as {
        zone: { managedNsgId: string };
        directions: { inbound: EvaluationRow[]; outbound: EvaluationRow[] };
      };
      const verdict = (address: string, port: number) =>
        evaluateFlow(
          [{ managedNsgId: zone.managedNsgId, ...directions }],
          {
            source: { address: "10.0.0.22", managedNsgId: zone.managedNsgId },
            destination: { address },
            protocol: "tcp",
            port,
          },
          { scopes: [] },
        ).outbound?.verdict;
      expect(verdict("10.29.0.42", 8443)).toBe("allow");
      expect(verdict("10.0.2.7", 443)).toBe("deny");
    },
  );
}
