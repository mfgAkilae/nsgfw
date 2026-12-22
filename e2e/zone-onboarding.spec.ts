import type { HandoverReview } from "../packages/model/dist/index.js";
import type { RuleWorkspace } from "../apps/web/src/rule-api.js";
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
    expect(requests).not.toContain("/api/zones/" + zoneId + "/flows");
    await viewer.getByRole("tab", { name: "Rules" }).press("ArrowRight");
    const settings = viewer.getByRole("tab", {
      name: german ? "Einstellungen" : "Settings",
      selected: true,
    });
    await expect(settings).toBeFocused();
    expect(requests.some((url) => url.includes("/flows"))).toBe(false);
    await settings.press("End");
    await expect(viewer.getByRole("tab", { name: "Flows" })).toBeFocused();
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
test("groups inventory workloads in the Managed ASG Object editor and reviews saved memberships", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Test Rule editor" }).click();
  await page.getByRole("link", { name: "Objects", exact: true }).click();
  await page.getByRole("button", { name: "New Object" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Object type").selectOption("managedAsg");
  await dialog.getByLabel("Name", { exact: true }).fill("Payments");
  const search = dialog.getByRole("searchbox");
  await search.fill("web-vm");
  await dialog
    .getByRole("checkbox", { name: "VM · web-vm", exact: true })
    .check();
  await dialog.getByRole("checkbox", { name: /web-second ·/ }).uncheck();
  await search.fill("payments-worker");
  await dialog
    .getByRole("checkbox", {
      name: "payments-worker · 10.27.1.10",
      exact: true,
    })
    .check();
  await search.fill("10.26.3.4");
  await dialog
    .getByRole("checkbox", { name: "private-db · 10.26.3.4", exact: true })
    .check();
  const memberships = [
    { vnet: "Spoke", nic: "web-primary", ip: "10.26.2.10" },
    { vnet: "Hub", nic: "payments-worker", ip: "10.27.1.10" },
  ];
  for (const { vnet, nic } of memberships) {
    const selected = dialog.getByRole("group", {
      name: vnet.toLowerCase() + " · asg-Payments-" + vnet,
      exact: true,
    });
    await expect(selected.getByRole("checkbox")).toHaveCount(1);
    await expect(
      selected.getByRole("checkbox", { name: nic, exact: true }),
    ).toBeChecked();
  }
  const endpoints = dialog.getByRole("group", {
    name: "Private endpoints (by IP)",
    exact: true,
  });
  await expect(endpoints.getByRole("checkbox")).toHaveCount(1);
  await expect(
    endpoints.getByRole("checkbox", { name: "private-db", exact: true }),
  ).toBeChecked();
  await search.fill("scale-set-node");
  await expect(dialog).toContainText("No matching workloads");
  await dialog.getByRole("button", { name: "Save Object" }).click();
  await expect(dialog).toHaveCount(0);
  await page.reload();
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await expect(dialog).toContainText("Managed ASGs and memberships");
  const network =
    "/subscriptions/aaa00000-0000-4000-8000-000000000002/resourcegroups/networks/providers/microsoft.network";
  for (const { vnet, nic, ip } of memberships) {
    const asgId =
      network + "/applicationsecuritygroups/asg-payments-" + vnet.toLowerCase();
    const group = dialog
      .getByRole("heading", {
        level: 4,
        name: "Create · " + asgId,
        exact: true,
      })
      .locator("..");
    await expect(group).toContainText(
      "After · " + network + "/virtualnetworks/" + vnet.toLowerCase(),
    );
    await expect(group.getByRole("listitem")).toHaveText([
      nic + " · " + network + "/networkinterfaces/" + nic + " · " + ip,
    ]);
  }
  const fallback = dialog
    .getByRole("heading", {
      level: 3,
      name: "Private endpoints (by IP)",
      exact: true,
    })
    .locator("..");
  const pin = fallback.getByRole("listitem");
  await expect(pin).toHaveCount(1);
  await expect(pin).toContainText(network + "/privateendpoints/private-db");
  await expect(pin).toContainText("After · 10.26.3.4");
  await expect(dialog).not.toContainText("networkinterfaces/web-second");
  await expect(dialog).not.toContainText(
    "networkinterfaces/endpoint-interface",
  );
});

test("creates an External ASG Address from the normal Object editor", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Test Rule editor" }).click();
  await page.getByRole("link", { name: "Objects", exact: true }).click();
  await page.getByRole("button", { name: "New Object" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Object type").selectOption("externalAsg");
  await dialog.getByLabel("Name", { exact: true }).fill("AKS nodes");
  const asgId =
    "/subscriptions/aaa00000-0000-4000-8000-000000000002/resourceGroups/Networks/providers/Microsoft.Network/applicationSecurityGroups/aks";
  await dialog.getByLabel("External ASG ID").fill(asgId);
  await dialog.getByRole("button", { name: "Save Object" }).click();
  await expect(dialog).toHaveCount(0);
  await page
    .getByRole("row")
    .filter({ hasText: "AKS nodes" })
    .getByRole("button")
    .click();
  await expect(
    page.getByRole("dialog").getByText(/An IPv6-only interface/),
  ).toBeVisible();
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
    if (subnet === "dual")
      await test.step("a stale proposal keeps the choices and says so", async () => {
        const { token } = (await (
          await page.request.get("/api/rule-base")
        ).json()) as RuleWorkspace;
        const id = "edit-in-another-tab";
        const edit = await page.request.put("/api/objects/addresses/" + id, {
          headers: { origin: new URL(page.url()).origin },
          data: {
            token,
            verb: "create",
            object: { kind: "ip", id, name: id, address: "10.26.4.9" },
          },
        });
        expect(edit.status(), await edit.text()).toBe(200);
        const proposal = page.waitForResponse(
          (response) =>
            response.request().method() === "GET" &&
            response.url().includes("/api/zones/onboarding?"),
        );
        await form
          .getByRole("button", { name: "Add Zone to Change set" })
          .click();
        expect((await proposal).status()).toBe(200);
        await expect(form.getByRole("alert")).toHaveText(
          "The Change set or subnet changed. Review the current proposal.",
        );
        await expect(form.getByLabel("Egress posture")).toHaveValue("strict");
        await expect(form.getByLabel("Zone name", { exact: true })).toHaveValue(
          name,
        );
      });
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

test("imports an attached NSG and confirms the translated traffic in Review", async ({
  page,
  browser,
}) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Test Rule editor" }).click();
  await page.getByRole("link", { name: "Zones", exact: true }).click();
  await page.getByRole("button", { name: "Candidates", exact: true }).click();
  await page.getByRole("button", { name: "adopt", exact: true }).click();
  const form = page.getByRole("dialog");
  await expect(form.getByLabel("Preserve behaviour")).toBeChecked();
  await form.getByLabel("Preserve behaviour").uncheck();
  await expect(form).toContainText("explicit allow Rules");
  await form.getByLabel("Preserve behaviour").check();
  await expect(form.getByLabel("Managed NSG name")).toHaveValue("Legacy-adopt");
  await expect(
    form.getByRole("region", { name: "Import result" }),
  ).toContainText("Allow-Web");
  await form.getByLabel("Egress posture").selectOption("strict");
  await form.getByRole("button", { name: "Add Zone to Change set" }).click();
  await expect(form).toHaveCount(0);
  await page.getByRole("button", { name: "Review", exact: true }).click();
  const review = page.getByRole("dialog", { name: "Review" });
  await expect(review).toContainText(
    "The translated NSG allows the same traffic",
  );
  await expect(review).toContainText("Legacy-adopt");
  const workspace = (await (
    await page.request.get("/api/rule-base")
  ).json()) as RuleWorkspace;
  const imported = workspace.rules.find((r) => r.name === "Allow-Web");
  if (!imported) throw new Error("Missing imported Rule");
  expect(
    (
      await page.request.put("/api/rules/" + imported.id, {
        headers: { origin: new URL(page.url()).origin },
        data: {
          verb: "edit",
          token: workspace.token,
          rule: { ...imported, comment: "Retain the reviewed HTTPS rule" },
        },
      })
    ).ok(),
  ).toBe(true);
  expect((await page.request.post("/fixture/change-import-source")).ok()).toBe(
    true,
  );
  await expect(
    review.getByText("Rule edits that Re-import replaces"),
  ).toBeVisible({ timeout: 15000 });
  await review.getByText("Rule edits that Re-import replaces").click();
  await expect(review).toContainText("Retain the reviewed HTTPS rule");
  await review.getByRole("button", { name: "Keep snapshot" }).click();
  await expect(
    review.getByRole("button", { name: "Keep snapshot" }),
  ).toHaveCount(0);
  await expect(review).toContainText("Traffic changes");
  await expect(
    review.getByText("Azure Activity Log", { exact: false }),
  ).toBeVisible();
  const current = (await (
    await page.request.get("/api/change-sets/current/preview")
  ).json()) as { setId: string; revision: number };
  const endpoint = `/api/change-sets/${current.setId}/previews/${String(current.revision)}/handover`;
  const setMode = async (mode: string) => {
    const response = await page.request.post(
      "/fixture/writer-repository/" + mode,
    );
    expect(response.ok()).toBe(true);
    return (await response.json()) as { reads: number; revision: string };
  };
  const read = async () => {
    const response = await page.request.get(endpoint);
    expect(response.status()).toBe(200);
    return (await response.json()) as HandoverReview;
  };
  const repository = async () =>
    (await read()).evidence[0]?.sources.find(
      (source) => source.source === "repository",
    );
  expect(await repository()).toBeUndefined();
  const before = await setMode("terraform");
  expect(before.reads).toBe(0);
  await setMode("denied");
  await review.getByRole("button").first().click();
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await expect(
    review.getByText("Environment repository · Unknown or incomplete"),
  ).toBeVisible();
  for (const mode of ["denied", "truncated", "missing", "partial", "moving"]) {
    const head = await setMode(mode);
    expect(await repository()).toEqual({
      source: "repository",
      status: "unknown",
      ...(!["denied", "moving"].includes(mode) && {
        repositoryRevision: head.revision,
      }),
      findings: [],
    });
  }
  expect((await setMode("available")).reads).toBeGreaterThan(before.reads);
  await setMode("add-dynamic");
  expect(await repository()).toMatchObject({
    status: "unknown",
    findings: [{ value: "network/legacy.tf" }],
  });
  const staticHead = await setMode("remove-dynamic");
  expect(await repository()).toEqual({
    source: "repository",
    status: "complete",
    findings: [
      {
        resourceId: expect.stringMatching(
          /networksecuritygroups\/legacy-adopt$/,
        ),
        operation: "Terraform azurerm_network_security_group",
        value: "network/legacy.tf",
        recordId: staticHead.revision,
      },
    ],
  });
  const origin = new URL(page.url()).origin;
  const [viewerGroup] = (await (
    await page.request.get("/api/access/principals?kind=group&q=Network")
  ).json()) as { id: string }[];
  if (!viewerGroup) throw new Error("Missing Viewer group");
  const grant = {
    scope: "zone:fixture-zone",
    principalId: viewerGroup.id,
    kind: "group",
  };
  expect(
    (
      await page.request.put("/api/access/assignments", {
        headers: { origin },
        data: { ...grant, role: "viewer" },
      })
    ).status(),
  ).toBe(204);
  const viewer = await browser.newContext({ baseURL: origin });
  try {
    const restricted = await viewer.newPage();
    await restricted.goto("/auth/login");
    await restricted.getByRole("link", { name: "Scoped viewer" }).click();
    await expect(restricted.getByText("Viewer · Read only")).toBeVisible();
    const result = await restricted.request.get(endpoint);
    expect(result.status()).toBe(404);
  } finally {
    await viewer.close();
    await page.request.delete("/api/access/assignments", {
      headers: { origin },
      data: grant,
    });
  }
  const template = await setMode("template");
  expect(await repository()).toEqual({
    source: "repository",
    status: "unknown",
    repositoryRevision: template.revision,
    findings: [],
  });
  const moduleHead = await setMode("add-module");
  expect(await repository()).toMatchObject({
    repositoryRevision: moduleHead.revision,
  });
  await review.getByRole("button").first().click();
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await expect(
    review.getByText("Environment repository · Unknown or incomplete"),
  ).toBeVisible();
  const submitEndpoint = `/api/change-sets/${current.setId}/decision`;
  const submitEvidence = (handoverKey: string | undefined) =>
    page.request.post(submitEndpoint, {
      headers: { origin },
      data: { decision: "submit", revision: current.revision, handoverKey },
    });
  const initial = await read();
  expect((await read()).key).toBe(initial.key);
  await review.getByLabel("Description").fill("Adopt existing NSG");
  for (const check of await review.getByRole("checkbox").all())
    await check.check();
  await review.getByRole("button", { name: "Submit", exact: true }).click();
  await expect(review).toContainText("Handover confirmed by");
  const first = await read();
  expect(first.confirmation?.id).toBeTruthy();
  expect((await submitEvidence(initial.key)).status()).toBe(409);
  expect((await read()).confirmation?.id).toBe(first.confirmation?.id);

  const changed = await setMode("change-module");
  const stale = await read();
  expect(stale.stale).toBe(true);
  expect(stale.key).not.toBe(initial.key);
  expect(await repository()).toEqual({
    source: "repository",
    status: "unknown",
    repositoryRevision: changed.revision,
    findings: [],
  });
  const staleReplay = await submitEvidence(initial.key);
  expect(staleReplay.status()).toBe(409);
  expect(await staleReplay.json()).toEqual({ reason: "writerHandoverChanged" });
  expect((await read()).confirmation?.id).toBe(first.confirmation?.id);
  expect((await submitEvidence(stale.key)).status()).toBe(204);
  const confirmed = await read();
  expect(confirmed.stale).toBe(false);
  expect(confirmed.confirmation?.id).not.toBe(first.confirmation?.id);
  expect((await submitEvidence(stale.key)).status()).toBe(409);
  expect((await read()).confirmation?.id).toBe(confirmed.confirmation?.id);

  await setMode("restore-writer");
  await review.getByRole("button").first().click();
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await expect(review).toContainText("network/legacy.tf");
  await expect(review).toContainText("Unknown or incomplete");
  const submit = review.getByRole("button", { name: "Submit", exact: true });
  const checks = review.getByRole("checkbox");
  await expect(submit).toBeDisabled();
  for (const check of await checks.all()) await check.check();
  await expect(submit).toBeEnabled();
  await setMode("move");
  await submit.click();
  await expect(review.getByRole("alert")).toContainText(
    "Writer evidence changed",
  );
  await expect(review).toContainText("network/current.tf");
  await expect(submit).toBeDisabled();
  for (const check of await checks.all()) await check.check();
  await submit.click();
  await expect(review).toContainText("Handover confirmed by");
  await review.getByRole("button").first().click();
  await page.getByRole("button", { name: "Commit", exact: true }).click();
  const commit = page.getByRole("dialog");
  await expect(commit).toContainText("Handover confirmed by");
  const handover = commit.getByRole("group", { name: /^Adopt in place/ });
  await expect(handover).toContainText("network/current.tf");
  await expect(handover.getByRole("checkbox")).toHaveCount(0);
  await expect(
    commit.getByRole("checkbox", { name: "Schedule Commit" }),
  ).not.toBeChecked();
  await commit.getByRole("button", { name: "Create Version" }).click();
  await expect(page).toHaveURL(/#\/versions$/);
  await setMode("arm");
});

test("resolves a blocking shared-NSG Import in German Review", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Test Rule editor" }).click();
  await page.getByRole("button", { name: "Deutsch", exact: true }).click();
  await page.getByRole("link", { name: "Zones", exact: true }).click();
  await page.getByRole("button", { name: "Kandidaten", exact: true }).click();
  await page.getByRole("button", { name: "swap", exact: true }).click();
  const form = page.getByRole("dialog");
  await form.getByLabel("Verhalten erhalten").uncheck();
  await expect(
    form.getByRole("region", { name: "Import-Ergebnis" }),
  ).toContainText("Legacy Rule ausgelassen");
  await form
    .getByRole("button", { name: "Zone zum Change set hinzufügen" })
    .click();
  await expect(form).toHaveCount(0);
  await page.getByRole("button", { name: "Review", exact: true }).click();
  const review = page.getByRole("dialog", { name: "Review" });
  await expect(review).toContainText("Blockierende Import-Hinweise");
  await expect(review).toContainText("Traffic-Änderungen");
  await review
    .getByRole("button", { name: "Auslassen dieser Legacy Rule bestätigen" })
    .click();
  await expect(review).toContainText("Legacy-Source-Port");
  await expect(review.locator("time")).toBeVisible();
  await expect(review).toContainText("Schreibzugriff übergeben");
  await expect(review).toContainText("Subnetzzuordnung wechseln");
  await expect(
    review.getByText("Repository der Umgebung", { exact: false }),
  ).toHaveCount(0);
  await review.getByLabel("Beschreibung").fill("Legacy NSG austauschen");
  const submit = review.getByRole("button", {
    name: "Einreichen",
    exact: true,
  });
  await expect(submit).toBeDisabled();
  for (const check of await review.getByRole("checkbox").all())
    await check.check();
  await submit.click();
  await expect(review).toContainText("Übergabe bestätigt von");
  await review.getByRole("button").first().click();
  await page.getByRole("button", { name: "Commit", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText(
    "Übergabe bestätigt von",
  );
  await page.getByRole("button", { name: "Version erstellen" }).click();
  await expect(page).toHaveURL(/#\/versions$/);
});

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
    expect(await onboarding.json()).not.toHaveProperty("existing");
    await retired.getByRole("button", { name: "subnet-a" }).click();
    await expect(dialog).toContainText("nsg-a");
    await expect(
      dialog.getByRole("button", { name: "Remove Zone" }),
    ).toHaveCount(0);
    await expect(
      dialog.getByRole("button", { name: "Add Zone to Change set" }),
    ).toBeVisible();
    await editor.keyboard.press("Escape");
    expect(
      (await page.request.post("/fixture/writer-repository/terraform")).ok(),
    ).toBe(true);
    await editor.getByRole("button", { name: "Deutsch", exact: true }).click();
    await retired.getByRole("button", { name: "subnet-a" }).click();
    await expect(dialog).toContainText("früheren Rollenzuweisungen");
    await dialog
      .getByRole("button", { name: "Zone zum Change set hinzufügen" })
      .click();
    await expect(dialog).toHaveCount(0);
    await editor.getByRole("button", { name: "Review", exact: true }).click();
    await expect(dialog).toContainText("subnet-a");
    await expect(dialog).toContainText("Schreibzugriff übergeben");
    await expect(dialog).toContainText("Bestehende NSG übernehmen");
    await expect(dialog).toContainText("nsg-a");
    await dialog.getByLabel("Beschreibung").fill("Subnetz wieder aufnehmen");
    const authorSubmit = dialog.getByRole("button", {
      name: "Einreichen",
      exact: true,
    });
    await expect(authorSubmit).toBeDisabled();
    for (const check of await dialog.getByRole("checkbox").all())
      await check.check();
    await authorSubmit.click();
    await expect(dialog).toContainText("Übergabe bestätigt von");
    const current = (await (
      await editor.request.get("/api/change-sets/current/preview")
    ).json()) as { setId: string; revision: number };
    const handover = (await (
      await editor.request.get(
        `/api/change-sets/${current.setId}/previews/${String(current.revision)}/handover`,
      )
    ).json()) as HandoverReview;
    expect(handover.confirmation?.id).toBeTruthy();
    expect(handover.confirmation?.evidence[0]?.zoneId).not.toBe(target.zoneId);
    expect(handover.confirmation?.evidence[0]?.sources).toContainEqual({
      source: "repository",
      status: "complete",
      findings: [
        expect.objectContaining({ resourceId: target.id.toLowerCase() }),
      ],
    });
    await dialog.getByRole("button").first().click();
    await editor.getByRole("button", { name: "Commit", exact: true }).click();
    await expect(dialog).toContainText("Übergabe bestätigt von");
    const commitRequest = editor.waitForRequest(
      (req) =>
        req.method() === "POST" &&
        new URL(req.url()).pathname === "/api/versions",
    );
    await dialog.getByRole("button", { name: "Version erstellen" }).click();
    expect((await commitRequest).postDataJSON()).toMatchObject({
      handoverConfirmationId: handover.confirmation?.id,
    });
    await expect(editor).toHaveURL(/#\/versions$/);
    await editor.goto("/#/zones");
    await expect(
      editor.getByRole("link", { name: "subnet-a", exact: true }),
    ).toBeVisible();
  } finally {
    await context.close();
    await page.request.post("/fixture/writer-repository/arm");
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
