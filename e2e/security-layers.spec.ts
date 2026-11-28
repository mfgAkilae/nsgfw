import { expect, test } from "@playwright/test";

test.use({
  baseURL:
    "http://127.0.0.1:" + (process.env.DEPLOYMENT_FIXTURE_PORT ?? "18092"),
});

for (const de of [false, true]) {
  test(`shows read-only Security layers in evaluation order (${de ? "DE" : "EN"})`, async ({
    page,
  }) => {
    await page.goto("/");
    await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
    await page.getByRole("link", { name: "Test Rule editor" }).click();
    if (de)
      await page.getByRole("button", { name: "Deutsch", exact: true }).click();
    const response = page.waitForResponse((r) =>
      r.url().endsWith("/api/zones/drift-lab/rules"),
    );
    await page.evaluate(() => {
      location.hash = "#/zones/drift-lab/rules";
    });
    expect((await response).status()).toBe(200);
    const summary = page.locator(".zone-security-band > summary");
    const admin = de
      ? "AVNM Security Admin Rules (1)"
      : "AVNM security admin rules (1)";
    const nic = de ? "NIC-Level-NSGs (1)" : "NIC-level NSGs (1)";
    await expect(summary).toHaveText([admin, nic]);
    await expect(
      page.getByText("block-admin-ssh", { exact: true }).first(),
    ).toBeHidden();
    await summary.first().click();
    await expect(
      page.getByRole("row", { name: /block-admin-ssh/ }),
    ).toContainText("Deny");
    await expect(page.getByText("netops", { exact: true })).toBeVisible();
    await expect(page.getByText(/workloads/)).toBeVisible();
    await summary.last().click();
    await expect(
      page.getByRole("row", { name: /deny-nic-inbound/ }),
    ).toBeVisible();
    await expect(
      page.getByText(de ? "Auf 1 von 2 Interfaces" : "On 1 of 2 interfaces"),
    ).toBeVisible();
    await expect(page.getByText("other-nic", { exact: true })).toHaveCount(0);
    await expect(
      page.locator(".zone-security-band").getByRole("button"),
    ).toHaveCount(0);
    const direct = page
      .getByRole("tabpanel")
      .locator(":scope > details, :scope > p");
    await expect(direct.first()).toContainText(admin);
    await expect(direct.last()).toContainText(nic);
    await page.getByRole("button", { name: "Outbound", exact: true }).click();
    await expect(direct.nth(1)).toContainText(nic);
    await expect(
      page.getByRole("row", { name: /always-allow-dns/ }),
    ).toContainText("AlwaysAllow");
    await summary.last().click();
    await expect(
      page.getByRole("row", { name: /AllowInternetOutBound/ }),
    ).toContainText(de ? "Azure Default" : "Azure default");
  });
}
