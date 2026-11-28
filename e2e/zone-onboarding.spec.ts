import { expect, test, type Browser, type Page } from "@playwright/test";
import type { ZoneOverview } from "../packages/model/dist/inventory.js";
import type { EvaluationRow } from "../packages/engine/dist/index.js";

async function readCommittedZone(
  page: Page,
  browser: Browser,
  name: string,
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
  const removal = await page.request.post(
    "/fixture/drop-subnet/" + (german ? "green" : "blue"),
  );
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
    const warning = german
      ? { en: /Only source Zones can enforce/, de: /Nur Source Zones können/ }
      : {
          en: /omits outbound deny rules/,
          de: /lässt ausgehende Deny-Regeln weg/,
        };
    for (const de of [!german, german]) {
      await viewer
        .getByRole("button", { name: de ? "Deutsch" : "English", exact: true })
        .click();
      await expect(
        viewer.getByText(de ? warning.de : warning.en),
      ).toBeVisible();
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
        german ? "Platform Exceptions (1)" : "Platform exceptions (1)",
        { exact: true },
      )
      .click();
    await expect(
      panel.getByRole("row").filter({ hasText: "nsgfw-platform-lb" }),
    ).toContainText("100");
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
    expect(requests).not.toContain("/api/zones/" + zoneId + "/flows");
    await viewer.getByRole("tab", { name: "Flows" }).click();
    const flows = viewer.getByRole("tabpanel", { name: "Flows" });
    await expect(
      flows.getByRole("row").filter({ hasText: "203.0.113.5" }),
    ).toContainText("DenyAllInBound");
    await expect(flows).toContainText(german ? "Neuester Flow" : "Newest flow");
    await expect(flows).toContainText(german ? "Diese Zone" : "This Zone");
    await flows
      .getByRole("button", {
        name: german ? "Erlaubt" : "Allowed",
        exact: true,
      })
      .click();
    await expect(flows).toContainText(
      german ? "Keine Flows entsprechen" : "No flows match",
    );
    await flows
      .getByRole("button", {
        name: german ? "Abgelehnt" : "Denied",
        exact: true,
      })
      .click();
    await flows.getByRole("button", { name: "Outbound", exact: true }).click();
    await expect(
      flows.getByRole("row").filter({ hasText: "203.0.113.5" }),
    ).toContainText("DenyAllOutBound");
    const window = flows.getByRole("combobox");
    await window.selectOption("7");
    await expect(flows).toContainText(
      german ? "Kein Zugriff auf Flow-Daten" : "No access to flow data",
    );
    await expect(flows.getByRole("table")).toHaveCount(0);
    await window.selectOption("30");
    await expect(flows).toContainText(
      german ? "Keine Flows in diesem Zeitfenster" : "No flows in this window",
    );
    await window.selectOption("1");
    await flows.getByRole("button", { name: new RegExp(rule.name) }).click();
    await expect(
      viewer.getByRole("tab", { name: "Rules", selected: true }),
    ).toBeVisible();
    await expect(viewer.locator("tr:focus")).toContainText(rule.name);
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
for (const language of ["en", "de"] as const) {
  test(
    "onboards a subnet, reads its committed Rules as a scoped Viewer, and picks the Zone in " +
      language,
    async ({ page, browser }) => {
      const german = language === "de",
        subnet = german ? "green" : "blue",
        name = "Workload " + subnet;
      await page.goto("/");
      await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
      await page.getByRole("link", { name: "Test Rule editor" }).click();
      await page.getByRole("link", { name: "Zones", exact: true }).click();
      if (german)
        await page
          .getByRole("button", { name: "Deutsch", exact: true })
          .click();
      await page
        .getByRole("button", {
          name: german ? "Kandidaten" : "Candidates",
          exact: true,
        })
        .click();
      await page.getByRole("button", { name: subnet, exact: true }).click();
      const form = page.getByRole("dialog");
      await expect(form.getByRole("checkbox")).toBeChecked();
      await expect(form).toContainText("UDP/TCP 53 → 10.26.0.4, 10.26.0.5");
      await expect(form).toContainText(
        german ? "explizite Allow Rules" : "Application Gateway v2",
      );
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
        ...(german ? ["nsgfw-denyall-out"] : []),
      ])
        await expect(review).toContainText(sys);
      await expect(review).toContainText(name + " DNS");
      await expect(review).toContainText("/subnets/" + subnet);
      await review.getByRole("button").first().click();
      await page.getByRole("button", { name: "Commit", exact: true }).click();
      const commit = page.getByRole("dialog");
      await commit
        .getByLabel(german ? "Beschreibung" : "Description")
        .fill(name);
      await commit
        .getByRole("button", {
          name: german ? "Version erstellen" : "Create Version",
        })
        .click();
      await expect(page).toHaveURL(/#\/versions$/);
      await readCommittedZone(page, browser, name, german);
      await page.goto("/#/rules");
      await page
        .getByRole("button", {
          name: german ? "Neue Rule" : "New Rule",
          exact: true,
        })
        .click();
      for (const side of ["Source", "Destination"]) {
        const picker = page
          .getByRole("dialog")
          .getByLabel(side, { exact: true });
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
    },
  );
}
