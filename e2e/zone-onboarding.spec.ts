import { expect, test, type Browser, type Page } from "@playwright/test";
import type { ZoneOverview } from "../packages/model/dist/inventory.js";
import type { EvaluationRow } from "../packages/engine/dist/index.js";

async function readCommittedZone(
  page: Page,
  browser: Browser,
  name: string,
  subnet: "blue" | "green" | "dual",
  german: boolean,
) {
  const origin = new URL(page.url()).origin;
  const zones = (await (
    await page.request.get("/api/zones")
  ).json()) as ZoneOverview[];
  const zoneId = zones
    .flatMap((env) => env.subnets)
    .find((s) => s.zoneName === name)?.zoneId;
  if (!zoneId) throw new Error("Missing committed Zone");
  const removal = await page.request.post("/fixture/drop-subnet/" + subnet);
  expect(removal.ok()).toBe(true);
  const [group] = (await (
    await page.request.get("/api/access/principals?kind=group&q=Network")
  ).json()) as { id: string }[];
  if (!group) throw new Error("Missing Viewer group");
  const assignment = {
    scope: "zone:" + zoneId,
    principalId: group.id,
    kind: "group",
    role: "viewer",
  };
  expect(
    (
      await page.request.put("/api/access/assignments", {
        headers: { origin },
        data: assignment,
      })
    ).status(),
  ).toBe(204);
  const context = await browser.newContext({ baseURL: origin });
  try {
    const viewer = await context.newPage();
    await viewer.goto("/auth/login");
    await viewer.getByRole("link", { name: "Scoped viewer" }).click();
    await expect(
      viewer.getByText(/Viewer · Read only|Leser · Nur lesen/),
    ).toBeVisible();
    const languageSwitch = viewer.getByRole("button", {
      name: german ? "Deutsch" : "English",
      exact: true,
    });
    if (await languageSwitch.isVisible()) await languageSwitch.click();
    await viewer.goto("/#/zones");
    const link = viewer.getByRole("link", { name, exact: true });
    const path = "/#/zones/" + zoneId + "/rules";
    await expect(link).toHaveAttribute("href", path.slice(1));
    await expect(
      viewer.locator('a[href^="#/zones/"][href$="/rules"]'),
    ).toHaveCount(1);
    await link.click();
    const warning =
      subnet === "green"
        ? { en: /Only source Zones can enforce/, de: /Nur Source Zones können/ }
        : {
            en: /omits outbound deny rules/,
            de: /lässt ausgehende Deny-Regeln weg/,
          };
    for (const de of [!german, german]) {
      await viewer
        .getByRole("button", { name: de ? "Deutsch" : "English", exact: true })
        .click();
      if (subnet !== "dual") {
        await expect(
          viewer.getByText(de ? warning.de : warning.en),
        ).toBeVisible();
      }
    }
    await expect(
      viewer.getByRole("tab", { name: "Rules", selected: true }),
    ).toBeVisible();
    await viewer.goto("about:blank");
    const requests: string[] = [];
    viewer.on("request", (request) => {
      requests.push(new URL(request.url()).pathname);
    });
    await viewer.goto(path);
    await expect(
      viewer.getByRole("heading", { name, exact: true }),
    ).toBeVisible();
    const panel = viewer.getByRole("tabpanel", { name: "Rules" });
    await panel
      .getByText(
        (german ? "Platform Exceptions" : "Platform exceptions") +
          (subnet === "dual" ? " (2)" : " (1)"),
        { exact: true },
      )
      .click();
    await expect(
      panel.getByRole("row").filter({
        has: viewer.getByText("nsgfw-platform-lb", { exact: true }),
      }),
    ).toContainText("100");
    if (subnet === "dual") {
      await expect(
        panel.getByRole("row").filter({ hasText: "nsgfw-platform-lb-v6" }),
      ).toContainText("101");
    }
    await panel.getByRole("button", { name: "Outbound", exact: true }).click();
    const detail = (await (
      await viewer.request.get("/api/zones/" + zoneId + "/rules")
    ).json()) as {
      rules: { id: string; name: string; number: number }[];
      directions: { outbound: EvaluationRow[] };
    };
    const rule = detail.rules.find((r) => r.name === name + " DNS");
    if (!rule) throw new Error("Missing DNS Rule");
    const dns = detail.directions.outbound.filter(
      (r) => r.origin.kind === "rule" && r.origin.ruleId === rule.id,
    );
    expect(dns.map((r) => r.protocol).sort()).toEqual(["Tcp", "Udp"]);
    for (const row of dns) {
      const compiled = panel
        .getByRole("row")
        .filter({ has: viewer.getByText(row.name, { exact: true }) });
      await expect(compiled.getByRole("rowheader")).toHaveText(
        `#${String(rule.number)} · ${rule.name}`,
      );
      await expect(
        compiled.getByRole("cell", { name: String(row.priority), exact: true }),
      ).toBeVisible();
    }
    await panel
      .getByText(
        german ? "Azure Default Rules (3)" : "Azure default rules (3)",
        { exact: true },
      )
      .click();
    await expect(
      panel.getByRole("row").filter({ hasText: "DenyAllOutBound" }),
    ).toContainText("65500");
    await expect(panel.getByRole("textbox")).toHaveCount(0);
    expect(requests).toContain("/api/zones/" + zoneId + "/rules");
    expect(requests).not.toContain("/api/rule-base");
  } finally {
    await context.close();
    expect(
      (
        await page.request.delete("/api/access/assignments", {
          headers: { origin },
          data: {
            scope: assignment.scope,
            principalId: group.id,
            kind: "group",
          },
        })
      ).status(),
    ).toBe(204);
  }
}

test.use({
  baseURL: "http://127.0.0.1:" + (process.env.ONBOARDING_PORT ?? "18086"),
});
for (const [language, subnet] of [
  ["en", "blue"],
  ["de", "green"],
  ["en", "dual"],
] as const) {
  test(`onboards ${subnet}, reads its committed Rules as a scoped Viewer, and picks the Zone in ${language}`, async ({
    page,
    browser,
  }) => {
    const german = language === "de",
      name = "Workload " + subnet;
    await page.goto("/");
    await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
    await page.getByRole("link", { name: "Test Rule editor" }).click();
    await page.getByRole("link", { name: "Zones", exact: true }).click();
    if (german)
      await page.getByRole("button", { name: "Deutsch", exact: true }).click();
    await page
      .getByRole("button", {
        name: german ? "Kandidaten" : "Candidates",
        exact: true,
      })
      .click();
    const candidate = page.getByRole("row").filter({
      has: page.getByRole("button", { name: subnet, exact: true }),
    });
    if (subnet === "dual")
      await expect(candidate).toContainText("10.26.4.0/24, fd00:26:0:4::/64");
    await candidate.getByRole("button", { name: subnet, exact: true }).click();
    const form = page.getByRole("dialog");
    await expect(form.getByRole("checkbox")).toBeChecked();
    await expect(form).toContainText("UDP/TCP 53 → 10.26.0.4, 10.26.0.5");
    const proposalText = {
      blue: "Application Gateway v2",
      green: "explizite Allow Rules",
      dual: "explicit allow Rules",
    };
    await expect(form).toContainText(proposalText[subnet]);
    // Internal DNS is elided on a destination-enforced source. Strict egress
    // makes both protocol rows observable in the committed Zone lens.
    await form.getByLabel("Egress posture").selectOption("strict");
    await form
      .getByLabel(german ? "Zone-Name" : "Zone name", { exact: true })
      .fill(name);
    await expect(
      form.getByLabel(german ? "Name der Managed NSG" : "Managed NSG name"),
    ).toHaveValue("nsg-" + subnet);
    await form
      .getByRole("button", {
        name: german
          ? "Zone zum Change set hinzufügen"
          : "Add Zone to Change set",
      })
      .click();
    await expect(form).toHaveCount(0);
    await page.getByRole("button", { name: "Review", exact: true }).click();
    const review = page.getByRole("dialog");
    const nsg = review
      .locator("summary")
      .filter({ hasText: "/networkSecurityGroups/nsg-" + subnet });
    await nsg.click();
    for (const sys of [
      "nsgfw-platform-lb",
      "nsgfw-denyall-in",
      ...(subnet !== "blue" ? ["nsgfw-denyall-out"] : []),
      ...(subnet === "dual"
        ? [
            "nsgfw-platform-lb-v6",
            "nsgfw-intrazone-in-v4",
            "nsgfw-intrazone-in-v6",
          ]
        : []),
    ])
      await expect(review).toContainText(sys);
    await expect(review).toContainText(name + " DNS");
    await expect(review).toContainText("/subnets/" + subnet);
    await review.getByRole("button").first().click();
    await page.getByRole("button", { name: "Commit", exact: true }).click();
    const commit = page.getByRole("dialog");
    await commit.getByLabel(german ? "Beschreibung" : "Description").fill(name);
    await commit
      .getByRole("button", {
        name: german ? "Version erstellen" : "Create Version",
      })
      .click();
    await expect(page).toHaveURL(/#\/versions$/);
    await readCommittedZone(page, browser, name, subnet, german);
    await page.goto("/#/rules");
    await page
      .getByRole("button", {
        name: german ? "Neue Rule" : "New Rule",
        exact: true,
      })
      .click();
    for (const side of ["Source", "Destination"]) {
      const picker = page.getByRole("dialog").getByLabel(side, { exact: true });
      await picker.selectOption({ label: name });
      await expect(picker.locator("option:checked")).toHaveText(name);
    }
    await page.goto("/#/versions");
    const version = page
      .getByRole("row")
      .filter({ has: page.getByRole("cell", { name, exact: true }) });
    await version.getByRole("button", { name: /Revert.*Commit/ }).click();
    const setup = page.getByRole("dialog");
    const remove = setup.getByRole("checkbox", { name: new RegExp(name) });
    await expect(remove).not.toBeChecked();
    await expect(setup).toContainText(/deny-all/i);
    await remove.check();
    await setup
      .getByRole("button", {
        name: german ? "Change set erstellen" : "Create Change set",
      })
      .click();
    const rollback = page.getByRole("dialog", { name: "Review" });
    await expect(rollback).toContainText(name + " DNS");
    await expect(rollback).toContainText(/Revert.*Commit/);
  });
}

test("a scoped Editor reviews the Rules using a Zone and commits its retirement", async ({
  page,
  browser,
}) => {
  await page.goto("/auth/login");
  await page.getByRole("link", { name: "Test administrator" }).click();
  await expect(page.getByRole("searchbox")).toBeVisible();
  const origin = new URL(page.url()).origin;
  const [group] = (await (
    await page.request.get("/api/access/principals?kind=group&q=Network")
  ).json()) as { id: string }[];
  const zones = (await (
    await page.request.get("/api/zones")
  ).json()) as ZoneOverview[];
  const target = zones
    .flatMap((e) => e.subnets)
    .find((z) => z.zoneName === "App subnet");
  if (!target || !group) throw new Error("Missing Zone or directory group");
  const grant = {
    scope: "vnet:" + target.vnetId,
    principalId: group.id,
    kind: "group",
    role: "editor",
  };
  expect(
    (
      await page.request.put("/api/access/assignments", {
        headers: { origin },
        data: grant,
      })
    ).status(),
  ).toBe(204);
  const context = await browser.newContext({ baseURL: origin });
  try {
    const editor = await context.newPage();
    await editor.goto("/auth/login");
    await editor.getByRole("link", { name: "Scoped viewer" }).click();
    const english = editor.getByRole("button", {
      name: "English",
      exact: true,
    });
    await expect(editor.getByRole("searchbox")).toBeVisible();
    if (await english.isVisible()) await english.click();
    await editor.goto("/#/zones");
    const row = editor.getByRole("row").filter({
      has: editor.getByRole("link", { name: "App subnet", exact: true }),
    });
    await row.getByRole("button", { name: "Remove Zone" }).click();
    const dialog = editor.getByRole("dialog");
    await expect(dialog).toContainText("App subnet health check");
    await expect(dialog).toContainText(
      "Delete Rule (empty source or destination)",
    );
    await dialog.getByRole("button", { name: /Remove from all Rules/ }).click();
    await expect(dialog).toHaveCount(0);
    await editor.getByRole("button", { name: "Review", exact: true }).click();
    await expect(dialog).toContainText("App subnet health check");
    await dialog.getByRole("button").first().click();
    await editor.getByRole("button", { name: "Commit", exact: true }).click();
    await dialog.getByLabel("Description").fill("Retire App subnet");
    await dialog.getByRole("button", { name: "Create Version" }).click();
    await expect(editor).toHaveURL(/#\/versions$/);
    await editor.goto("/#/zones");
    const retired = editor.getByRole("row").filter({ hasText: "Retired NSG" });
    await expect(retired).toContainText("nsg-a");
    const onboarding = await editor.request.get("/api/zones/onboarding", {
      params: {
        environmentId: "aaa00000-0000-4000-8000-000000000001",
        subnetId: target.id,
      },
    });
    expect(onboarding.status()).toBe(200);
    await retired.getByRole("button", { name: "subnet-a" }).click();
    await expect(dialog).toContainText("nsg-a");
    await expect(
      dialog.getByRole("button", { name: "Remove Zone" }),
    ).toHaveCount(0);
    await expect(
      dialog.getByRole("button", { name: "Add Zone to Change set" }),
    ).toBeVisible();
    await editor.keyboard.press("Escape");
    await editor.getByRole("button", { name: "Deutsch", exact: true }).click();
    await retired.getByRole("button", { name: "subnet-a" }).click();
    await expect(dialog).toContainText("früheren Rollenzuweisungen");
    await dialog
      .getByRole("button", { name: "Zone zum Change set hinzufügen" })
      .click();
    await expect(dialog).toHaveCount(0);
    await editor.getByRole("button", { name: "Review", exact: true }).click();
    await expect(dialog).toContainText("subnet-a");
    await dialog.getByRole("button").first().click();
    await editor.getByRole("button", { name: "Commit", exact: true }).click();
    await dialog.getByLabel("Beschreibung").fill("Subnetz wieder aufnehmen");
    await dialog.getByRole("button", { name: "Version erstellen" }).click();
    await expect(editor).toHaveURL(/#\/versions$/);
    await editor.goto("/#/zones");
    await expect(
      editor.getByRole("link", { name: "subnet-a", exact: true }),
    ).toBeVisible();
  } finally {
    await context.close();
    await page.request.delete("/api/access/assignments", {
      headers: { origin },
      data: {
        scope: grant.scope,
        kind: grant.kind,
        principalId: grant.principalId,
      },
    });
  }
});
