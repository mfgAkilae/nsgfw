import { expect } from "@playwright/test";
import type {
  FlowImpact,
  ZoneFlows,
  ZoneSettings,
} from "../packages/model/dist/index.js";
import type { RuleWorkspace } from "../apps/web/src/rule-api.js";
import { test } from "./isolated-settings.js";

test.use({ flowHelpers: true });

const target = "/api/zones/fixture-zone";
const vnetDestination = "10.0.2.7";
const otherDestination = "10.29.0.42";

test("checks observed VNet traffic against Selected Settings and writes a Rule only to Current in EN and DE", async ({
  page,
}) => {
  test.setTimeout(45000);
  await page.goto("/auth/login");
  await page.getByRole("link", { name: "Test Rule editor" }).click();

  const workspace = async () => {
    const response = await page.request.get("/api/rule-base");
    expect(response.ok()).toBe(true);
    return (await response.json()) as RuleWorkspace;
  };
  await page.getByRole("button", { name: "New Rule", exact: true }).click();
  const editor = page.getByRole("dialog");
  await editor.getByLabel("Name", { exact: true }).fill("Parked private Rule");
  await editor
    .getByLabel("Source", { exact: true })
    .selectOption("fixture-zone");
  await editor.getByRole("button", { name: "Add Rule", exact: true }).click();
  await expect(editor).toHaveCount(0);
  const parked = (await workspace()).changeSet;
  if (!parked) throw new Error("Missing private draft");

  await page.getByRole("link", { name: "Change sets", exact: true }).click();
  await page
    .getByRole("button", { name: "New Change set", exact: true })
    .click();
  await expect
    .poll(async () => (await workspace()).changeSet?.id)
    .not.toBe(parked.id);
  const current = (await workspace()).changeSet;
  if (!current) throw new Error("Missing Current Change set");
  await page.getByRole("link", { name: "Zones", exact: true }).click();
  await page.getByRole("link", { name: "App subnet", exact: true }).click();
  await page.getByRole("tab", { name: "Settings", exact: true }).click();

  const observed = await page.request.get(
    target + "/flows?direction=outbound&days=30",
  );
  expect(observed.ok()).toBe(true);
  expect((await observed.json()) as ZoneFlows).toMatchObject({
    status: "ready",
    rows: expect.arrayContaining([
      expect.objectContaining({
        source: "10.0.0.22",
        destination: vnetDestination,
        allowed: true,
        port: 443,
      }),
    ]),
  });
  const strict = page.getByRole("radio", { name: /strict/i });
  const inherited = () =>
    page.getByRole("switch", { name: /Outbound (to|zu) VirtualNetwork/ });
  async function selectedImpact(action: () => Promise<void>) {
    const result = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        url.pathname === target + "/flows" &&
        url.searchParams.get("direction") === "outbound" &&
        url.searchParams.has("impactSettings")
      );
    });
    await action();
    const response = await result;
    expect(response.ok()).toBe(true);
    const data = (await response.json()) as FlowImpact;
    if (data.status !== "ready" || !data.selected)
      throw new Error("Missing Selected Settings evidence");
    // The fixture includes one malformed aggregate. Every other observed row
    // must have a determinate verdict, including the VNet fallback.
    expect(data.selected.uncertain).toBe(1);
    return data.selected.rows.map((row) => row.destination);
  }
  expect(await selectedImpact(() => strict.check())).not.toContain(
    vnetDestination,
  );
  await expect(
    page.getByText(otherDestination, { exact: false }),
  ).toBeVisible();
  await page.getByRole("radio", { name: /Destination decides/ }).check();
  expect(await selectedImpact(() => inherited().uncheck())).not.toContain(
    vnetDestination,
  );
  expect(await selectedImpact(() => strict.check())).toContain(vnetDestination);
  await expect(
    page.getByRole("listitem").filter({ hasText: vnetDestination }),
  ).toBeVisible();

  await page.getByRole("button", { name: "Deutsch", exact: true }).click();
  await expect(
    page.getByRole("tab", { name: "Einstellungen", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  const row = page.getByRole("listitem").filter({ hasText: vnetDestination });
  const staged = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === target + "/flows/rules" &&
      response.request().method() === "POST",
  );
  await row.getByRole("button", { name: "Neue Rule", exact: true }).click();
  const response = await staged;
  expect(response.status()).toBe(200);
  const { createdRuleId } = (await response.json()) as {
    createdRuleId: string;
  };
  await expect(editor.getByRole("textbox").first()).toHaveValue(
    "Allow TCP 443",
  );
  const readback = await workspace();
  expect(readback.changeSet?.id).toBe(current.id);
  expect(readback.rules.at(-1)).toMatchObject({
    id: createdRuleId,
    action: "allow",
    enabled: true,
    comment: expect.stringContaining(vnetDestination),
  });
  const savedRule = readback.rules.find((rule) => rule.id === createdRuleId);
  expect(readback.objects).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: savedRule?.source[0],
        kind: "ip",
        address: "10.0.0.22",
      }),
      expect.objectContaining({
        id: savedRule?.destination[0],
        kind: "ip",
        address: vnetDestination,
      }),
      expect.objectContaining({
        id: savedRule?.service[0],
        kind: "service",
        protocol: "tcp",
        ports: { from: 443, to: 443 },
      }),
    ]),
  );
  expect(readback.rules.map((rule) => rule.name)).not.toContain(
    "Parked private Rule",
  );

  await page.keyboard.press("Escape");
  await expect(editor).toHaveCount(0);
  await expect(strict).toBeChecked();
  await expect(inherited()).not.toBeChecked();
  await expect(
    page.getByRole("listitem").filter({ hasText: otherDestination }),
  ).toBeVisible();
  await expect(row).toHaveCount(0);
  const switcher = page.getByRole("combobox", {
    name: "Change set wechseln",
    exact: true,
  });
  await expect(switcher).toHaveValue(current.id);
  await expect(switcher).toBeEnabled();
  let releaseRefresh: (() => void) | undefined;
  const refresh = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });
  // Hold the token refresh while the settings write becomes visible.
  await page.route("**/api/change-sets", async (route) => {
    await refresh;
    await route.continue();
  });
  try {
    await page
      .getByRole("button", { name: "Im Change set speichern", exact: true })
      .click();
    await expect(
      page.getByText("In deinem Change set", { exact: true }),
    ).toBeVisible();
    await expect(switcher).toBeDisabled();
  } finally {
    releaseRefresh?.();
  }
  const settings = await page.request.get(target + "/settings");
  expect(settings.ok()).toBe(true);
  expect((await settings.json()) as { value: ZoneSettings }).toMatchObject({
    value: {
      egressPosture: "strict",
      inheritedDefaults: { outboundToVirtualNetwork: false },
    },
  });

  await expect(switcher).toBeEnabled();
  const selection = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname ===
        "/api/change-sets/" + parked.id + "/current" &&
      response.request().method() === "PUT",
  );
  await switcher.selectOption(parked.id);
  expect((await selection).status()).toBe(204);
  await expect
    .poll(async () => (await workspace()).changeSet?.id)
    .toBe(parked.id);
  const restored = await workspace();
  expect(restored.changeSet).toMatchObject({
    id: parked.id,
    revision: parked.revision,
  });
  expect(restored.rules).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: "Parked private Rule" }),
    ]),
  );
  expect(restored.rules.map((rule) => rule.id)).not.toContain(createdRuleId);
});
