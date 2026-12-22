import {
  readRecoveryImportEvidence,
  replaceRecoveryRules,
} from "../packages/db/test/recovery-import-fixture.ts";
import { setTimeout as delay } from "node:timers/promises";
import { deploymentArm } from "../packages/azure/dist/index.js";
import { openDatabase, withRecoveryWrite } from "../packages/db/dist/index.js";
import { fakeCredential } from "../packages/azure/test/inventory-fixture.ts";
import { deploymentFixture } from "../packages/azure/test/deployment-fixture.ts";
import { expect } from "@playwright/test";
import { test } from "./isolated-settings.js";

test("requires fresh InstanceAdmin sign-in for manual Recovery and shows the reason to a refused visitor", async ({
  page,
  instanceSchema,
}) => {
  const reason = "Restore drill in Vienna";
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Access administrator" }).click();
  await page.goto("/#/admin/instance");
  const start = page.getByRole("button", { name: "Start Recovery mode" });
  await start.click();
  await page.getByRole("textbox", { name: "Reason for recovery" }).fill(reason);
  await start.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText(reason);
  const popup = page.context().waitForEvent("page");
  await dialog.getByRole("button", { name: "Sign in with Microsoft" }).click();
  const login = await popup;
  if (!process.env.DATABASE_URL)
    throw Error("Missing browser fixture database");
  const address = new URL(process.env.DATABASE_URL);
  address.searchParams.set("options", "-c search_path=" + instanceSchema);
  const peer = openDatabase(address.href);
  const id =
    "/subscriptions/00221100-0000-4000-8000-00000000f001/resourceGroups/fixture/providers/Microsoft.Network/networkSecurityGroups/fixture";
  const fixture = deploymentFixture("unused-subnet");
  let sent = () => {},
    release = () => {};
  const dispatched = new Promise<void>((resolve) => {
    sent = resolve;
  });
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const arm = deploymentArm(
    fakeCredential,
    { run: async (_scope, send) => (await send()).value },
    {
      async sendRequest(req) {
        const response = await fixture.transport.sendRequest(req);
        sent();
        await hold;
        return response;
      },
    },
  );
  const write = arm.write(
    id,
    null,
    {
      kind: "nsg",
      rules: [],
      tags: {},
      location: "eastus",
      flushConnection: false,
    },
    undefined,
    (send) => withRecoveryWrite(peer, "automatic", send),
  );
  try {
    await dispatched;
    expect(fixture.writes).toEqual([id]);
    const callback = login.waitForResponse(
      (r) => new URL(r.url()).pathname === "/auth/callback",
    );
    await Promise.all([
      login.getByRole("link", { name: "Access administrator" }).click(),
      (async () => {
        await expect
          .poll(
            async () =>
              (
                (await (
                  await page.request.get("/api/instance/recovery")
                ).json()) as { reason: string | null }
              ).reason,
          )
          .toBe(reason);
        // The activation has committed, but the original ARM response is still in flight.
        expect(
          await Promise.race([
            callback.then(() => "redirected"),
            delay(250, "pending"),
          ]),
        ).toBe("pending");
        release();
      })(),
    ]);
    const redirect = await callback;
    expect(redirect.status()).toBe(302);
    expect(redirect.headers().location).toMatch(/\/done$/);
  } finally {
    release();
    try {
      await write;
    } finally {
      await peer.destroy();
    }
  }
  await expect(
    page.getByRole("status").filter({ hasText: reason }),
  ).toBeVisible();
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Test guest" }).click();
  await expect(page.getByRole("status")).toContainText(reason);
  await expect(page.getByRole("status")).toContainText("access@example.test");
  expect(await page.getByRole("status").locator("time").innerText()).not.toBe(
    "",
  );
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Test administrator" }).click();
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: "Commits and Deployments are paused" }),
  ).toBeVisible();
  // The preceding API can still answer the expiry request during a rolling upgrade.
  await page.route("**/api/instance/rule-expiry", (route) =>
    route.fulfill({ json: { notices: [], prepared: [] } }),
  );
  const expiry = page.waitForResponse((r) =>
    r.url().endsWith("/api/instance/rule-expiry"),
  );
  await page.goto("/#/admin/health");
  await expiry;
  await expect(
    page.getByRole("heading", { name: "Recovery mode" }),
  ).toBeVisible();
});

for (const language of ["en", "de"] as const) {
  test(
    "ends Recovery after checking the differences and signing in again in " +
      language,
    async ({ page, instanceSchema }) => {
      if (!process.env.DATABASE_URL)
        throw Error("Missing browser fixture database");
      const url = new URL(process.env.DATABASE_URL);
      url.searchParams.set("options", "-c search_path=" + instanceSchema);
      await page.goto("/");
      const peer = openDatabase(url.href);
      try {
        const { checkRecovery } = await import("../packages/db/dist/index.js");
        const { recoveryProbe } =
          await import("../scripts/test-recovery-probe.ts");
        await checkRecovery(peer, {
          ...recoveryProbe,
          marker: "browser drill",
        });
      } finally {
        await peer.destroy();
      }
      await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
      await page.getByRole("link", { name: "Test administrator" }).click();
      if (language === "de")
        await page
          .getByRole("button", { name: "Deutsch", exact: true })
          .click();
      const de = language === "de";
      await expect(
        page.getByRole("heading", {
          name: de ? "Der Datenbank unbekannt" : "Unknown to the database",
        }),
      ).toBeVisible();
      await page
        .getByRole("button", { name: /App networks · recovery-lost/ })
        .click();
      const leave = page.getByRole("button", {
        name: de ? "Als Drift belassen" : "Leave as Drift",
      });
      await leave.click();
      await expect(leave).toBeDisabled();
      await page.goto("/#/rules");
      const band = page.locator(".recovery-band");
      await expect(band).toContainText(de ? "Abweichungen" : "Differences");
      await band.getByRole("link").click();
      const button = page.getByRole("button", {
        name: de ? "Recovery-Modus beenden" : "End Recovery mode",
      });
      await button.click();
      await expect(page.getByRole("dialog")).toContainText("recovery-lost");
      await expect(page.getByRole("dialog")).toContainText(
        de ? "noch nicht bestätigt" : "could not yet be confirmed",
      );
      await page
        .getByRole("dialog")
        .getByRole("textbox")
        .fill("Verified differences");
      await button.click();
      const challenge = page.getByRole("dialog");
      await expect(challenge).toContainText("Verified differences");
      const popup = page.context().waitForEvent("page");
      await challenge.getByRole("button", { name: /Microsoft/ }).click();
      await (
        await popup
      )
        .getByRole("link", { name: "Test administrator" })
        .click();
      await expect(page.locator("nav a[href='#/recovery']")).toHaveCount(0);
      await expect
        .poll(
          async () =>
            (
              (await (
                await page.request.get("/api/instance/recovery")
              ).json()) as { mode: string }
            ).mode,
        )
        .toBe("normal");
    },
  );
}

test.describe("unattached NSG", () => {
  test.use({ recoveryDeployment: true, detachedNsg: true });
  test("GET Drift omits the flow preview of an unattached NSG", async ({
    page,
    instanceSchema,
  }) => {
    await page.goto("/");
    await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
    await page.getByRole("link", { name: "Test administrator" }).click();
    const report = async () => {
      const res = await page.request.get("/api/deployments/drift");
      expect(res.status()).toBe(200);
      return (
        (await res.json()) as {
          resources: {
            kind: string;
            resourceId: string;
            environmentId: string;
            flowPreview?: unknown;
          }[];
        }
      ).resources;
    };
    const selected = (await report()).find(
      (r) =>
        r.kind === "nsg" &&
        r.resourceId.endsWith("/networksecuritygroups/app-nsg"),
    );
    if (!selected || !process.env.DATABASE_URL)
      throw Error("Missing selected fixture NSG");
    const url = new URL(process.env.DATABASE_URL);
    url.searchParams.set("options", "-c search_path=" + instanceSchema);
    const db = openDatabase(url.href);
    try {
      const { snapshot } = await db
        .selectFrom("network_observation")
        .select("snapshot")
        .where("environment_id", "=", selected.environmentId)
        .where("complete", "=", true)
        .executeTakeFirstOrThrow();
      expect(snapshot?.subnets).toEqual([
        expect.objectContaining({
          id: expect.stringMatching(/\/subnets\/app-subnet$/),
          nsgId: null,
        }),
      ]);
      expect(
        snapshot?.managedNsgs?.find(
          (n) => n.snapshot.id === selected.resourceId,
        )?.snapshot.subnetIds,
      ).toEqual([]);
      expect(selected).not.toHaveProperty("flowPreview");
    } finally {
      await db.destroy();
    }
  });
});
test.describe("selected Recovery actions", () => {
  test.use({ recoveryDeployment: true });
  for (const language of ["en", "de"]) {
    for (const action of ["adopt", "overwrite"])
      test(
        action + " for the reviewed NSG in Recovery in " + language,
        async ({ page, instanceSchema }) => {
          if (!process.env.DATABASE_URL)
            throw Error("Missing fixture database");
          const url = new URL(process.env.DATABASE_URL);
          url.searchParams.set("options", "-c search_path=" + instanceSchema);
          await page.goto("/");
          const peer = openDatabase(url.href);
          try {
            const { checkRecovery } =
              await import("../packages/db/dist/index.js");
            const { recoveryProbe } =
              await import("../scripts/test-recovery-probe.ts");
            await checkRecovery(peer, {
              ...recoveryProbe,
              marker: "Recovery action drill",
            });
          } finally {
            await peer.destroy();
          }
          await page
            .getByRole("link", { name: "Sign in with Microsoft" })
            .click();
          await page.getByRole("link", { name: "Test administrator" }).click();
          if (language === "de")
            await page
              .getByRole("button", { name: "Deutsch", exact: true })
              .click();
          if (action === "overwrite") {
            await page
              .getByRole("button", { name: "West · app-subnet" })
              .click();
            await page
              .getByRole("button", {
                name: language === "de" ? "Überschreiben" : "Overwrite",
                exact: true,
              })
              .click();
            const confirmation = page.getByRole("dialog");
            await expect(confirmation).toContainText("app-nsg-old");
            await expect(confirmation).toContainText(
              language === "de"
                ? "reichen für den Flow-Vergleich"
                : "Flow comparison unavailable",
            );
            await expect(confirmation).toContainText(
              language === "de" ? "Keine" : "None",
            );
            // One failed poll keeps the open review.
            const differences = "**/api/instance/recovery/differences";
            await page.route(differences, (route) =>
              route.fulfill({ status: 503 }),
            );
            await page.evaluate(() =>
              window.dispatchEvent(new Event("visibilitychange")),
            );
            await expect(
              page.locator('.recovery-differences [role="alert"]'),
            ).toBeVisible();
            await expect(confirmation).toContainText("app-nsg-old");
            await page.unroute(differences);
            // The fixture has no membership Drift, so add an interface.
            await page.route(differences, async (route) => {
              const response = await route.fetch();
              const rows = (await response.json()) as object[];
              const nic = "/subscriptions/s/networkinterfaces/vm-web";
              await route.fulfill({
                response,
                json: [
                  ...rows,
                  {
                    ...rows[0],
                    resourceId: nic + "1",
                    revision: "membership",
                    group: "changed",
                    database: { kind: "nic", asgs: ["asg-admins"] },
                    azure: { applicationSecurityGroups: [] },
                    overwrites: [nic + "1", nic + "2"],
                    flowPreview: [{ opens: true, flow: "10.0.0.4 → db" }],
                    resolved: false,
                    handoverPending: false,
                    selection: {
                      checkedAt: "2026-12-21T00:00:00.000Z",
                      differences: [
                        {
                          field: "applicationSecurityGroups/asg-admins",
                          azure: "false",
                          deployed: "true",
                        },
                      ],
                    },
                  },
                ],
              });
            });
            await confirmation
              .getByRole("button", {
                name: language === "de" ? "Abbrechen" : "Cancel",
              })
              .click();
            await page.reload();
            await page.getByRole("button", { name: "West · vm-web1" }).click();
            await page
              .getByRole("button", {
                name: language === "de" ? "Überschreiben" : "Overwrite",
                exact: true,
              })
              .click();
            for (const text of [
              "networkinterfaces/vm-web2",
              "10.0.0.4 → db",
              "applicationSecurityGroups/asg-admins: false → true",
            ])
              await expect(confirmation).toContainText(text);
            await page.unroute(differences);
            await confirmation
              .getByRole("button", {
                name: language === "de" ? "Abbrechen" : "Cancel",
              })
              .click();
          }
          await page.getByRole("button", { name: "West · app-nsg" }).click();
          if (action === "adopt") {
            await expect(
              page.getByRole("button", { name: /securityRules\/nsgfw-rlost/ }),
            ).toBeDisabled();
            const adopt = page.waitForResponse((r) =>
              r.url().endsWith("/api/deployments/drift/adopt"),
            );
            await page
              .getByRole("button", { name: /securityRules\/nsgfw-rapp/ })
              .click();
            expect((await adopt).status()).toBe(201);
            await expect(
              page.getByRole("button", { name: /securityRules\/nsgfw-rapp/ }),
            ).toBeDisabled();
            await expect
              .poll(
                async () =>
                  (
                    (await (
                      await page.request.get("/api/instance/recovery")
                    ).json()) as { mode: string }
                  ).mode,
              )
              .toBe("recovery");
            return;
          }
          const overwrite = language === "de" ? "Überschreiben" : "Overwrite";
          await page
            .getByRole("button", { name: overwrite, exact: true })
            .click();
          const dialog = page.getByRole("dialog");
          await expect(dialog).toContainText("/networksecuritygroups/app-nsg");
          await expect(dialog).toContainText(
            language === "de"
              ? "reichen für den Flow-Vergleich"
              : "Flow comparison unavailable",
          );
          const sent = page.waitForResponse((r) =>
            r.url().endsWith("/api/deployments/drift/overwrite"),
          );
          await dialog
            .getByRole("button", { name: overwrite, exact: true })
            .click();
          const queued = await sent;
          expect(queued.status()).toBe(202);
          expect(queued.request().postDataJSON()).toMatchObject({
            checkedAt: expect.any(String),
            recoveryConfirmed: true,
          });
          await expect
            .poll(
              async () => {
                const rows = (await (
                  await page.request.get("/api/deployments")
                ).json()) as {
                  status: string;
                  overwriteId?: string;
                  description: string;
                }[];
                return rows
                  .filter((r) => r.overwriteId)
                  .map((r) => [r.status, r.description.split("/").at(-1)]);
              },
              { timeout: 25000 },
            )
            .toEqual([["deployed", "app-nsg"]]);
        },
      );
  }
});

test.describe("Recovery Import", () => {
  test.use({ recoveryOnboarding: true });
  for (const language of ["en", "de"])
    test(
      "imports the selected marked NSG into Review in " + language,
      async ({ page, instanceSchema }) => {
        await page.goto("/");
        if (!process.env.DATABASE_URL)
          throw Error("Missing browser fixture database");
        const url = new URL(process.env.DATABASE_URL);
        url.searchParams.set("options", "-c search_path=" + instanceSchema);
        const peer = openDatabase(url.href);
        try {
          const { checkRecovery } =
            await import("../packages/db/dist/index.js");
          const { recoveryProbe } =
            await import("../scripts/test-recovery-probe.ts");
          await checkRecovery(peer, {
            ...recoveryProbe,
            marker: "Recovery import drill",
          });
        } finally {
          await peer.destroy();
        }
        await page
          .getByRole("link", { name: "Sign in with Microsoft" })
          .click();
        await page.getByRole("link", { name: "Test administrator" }).click();
        if (language === "de")
          await page
            .getByRole("button", { name: "Deutsch", exact: true })
            .click();
        await page
          .getByRole("button", { name: /App networks · legacy-adopt/i })
          .click();
        const proposed = page.waitForResponse((r) =>
          r.url().includes("/api/zones/onboarding?"),
        );
        await page.getByRole("button", { name: /Import.* · adopt/ }).click();
        const response = await proposed;
        expect(response.status()).toBe(200);
        const params = new URL(response.url()).searchParams;
        const subnetId = params.get("subnetId"),
          recoveryResourceId = params.get("recoveryResourceId"),
          environmentId = params.get("environmentId");
        if (!subnetId || !recoveryResourceId || !environmentId)
          throw Error("Incomplete Recovery selection");
        for (const override of [
          { recoveryRevision: "0".repeat(64) },
          { recoverySince: "2001-01-01T00:00:00Z" },
          { subnetId: subnetId.replace(/adopt$/, "swap") },
          { recoveryResourceId: recoveryResourceId + "x" },
        ]) {
          expect(
            (
              await page.request.get("/api/zones/onboarding", {
                params: { ...Object.fromEntries(params), ...override },
              })
            ).status(),
          ).toBe(409);
        }
        expect(
          (
            await page.request.get("/api/zones/onboarding", {
              params: {
                environmentId,
                subnetId,
              },
            })
          ).status(),
        ).toBe(409);
        const proposal = (await response.json()) as {
          token: string;
          name: string;
          proposalKey: string;
        };
        const valid = {
          ...Object.fromEntries(params),
          name: proposal.name,
          token: proposal.token,
          proposalKey: proposal.proposalKey,
          includeDns: false,
          egressPosture: "strict",
          importMode: "import",
        };
        for (const patch of [
          { proposalKey: "obsolete" },
          { recoveryRevision: "1".repeat(64) },
          { environmentId: "ed5a14fa-de98-4707-9a2c-d10331eb2064" },
        ]) {
          const rejected = await page.request.post("/api/zones/onboarding", {
            headers: { origin: new URL(page.url()).origin },
            data: { ...valid, ...patch },
          });
          expect(rejected.status()).toBe(409);
        }
        const inventoryDb = openDatabase(url.href);
        try {
          const { snapshot } = await inventoryDb
            .selectFrom("network_observation")
            .select("snapshot")
            .where("environment_id", "=", environmentId)
            .executeTakeFirstOrThrow();
          if (!snapshot) throw Error("Missing complete inventory");
          await replaceRecoveryRules(inventoryDb, environmentId);
          const stale = await page.request.post("/api/zones/onboarding", {
            headers: { origin: new URL(page.url()).origin },
            data: valid,
          });
          expect(stale.status()).toBe(409);
          await inventoryDb
            .updateTable("network_observation")
            .set({ snapshot: JSON.stringify(snapshot) })
            .where("environment_id", "=", environmentId)
            .execute();
        } finally {
          await inventoryDb.destroy();
        }
        const form = page.locator(".zone-onboarding");
        await expect(form.getByRole("region")).toContainText("Allow-Web");
        const posted = page.waitForResponse(
          (r) =>
            r.url().endsWith("/api/zones/onboarding") &&
            r.request().method() === "POST",
        );
        await form
          .getByRole("button", {
            name: /Add Zone to Change set|Zone zum Change set hinzufügen/,
          })
          .click();
        expect((await posted).ok()).toBe(true);
        await expect(
          page.getByRole("dialog", { name: "Review" }),
        ).toContainText("Legacy-adopt");
        const workspace = (await (
          await page.request.get("/api/rule-base")
        ).json()) as { rules: { name: string }[] };
        expect(workspace.rules).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ name: "Allow-Web" }),
          ]),
        );
        const evidence = openDatabase(url.href);
        try {
          const rows = await readRecoveryImportEvidence(evidence);
          expect(rows).toEqual([
            {
              nsg: recoveryResourceId,
              revision: params.get("recoveryRevision"),
              action: "onboardZone",
              setId: expect.any(String),
            },
          ]);
        } finally {
          await evidence.destroy();
        }
      },
    );
});
