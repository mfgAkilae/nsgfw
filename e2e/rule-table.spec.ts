import { withFixturePublicationLock } from "./fixture-publication.ts";
import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { openDatabase } from "../packages/db/dist/index.js";
import type { RuleWorkspace } from "../apps/web/src/rule-api.js";

const origin =
  "http://127.0.0.1:" + (process.env.IDENTITY_FIXTURE_PORT ?? "18082");
test.use({ baseURL: origin, viewport: { width: 1500, height: 900 } });

async function signIn(page: Page) {
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Test Rule editor" }).click();
  await expect(page.getByRole("searchbox")).toBeVisible();
}
async function workspace(page: Page) {
  const res = await page.request.get(origin + "/api/rule-base");
  expect(res.ok()).toBe(true);
  return (await res.json()) as RuleWorkspace;
}
async function create(
  page: Page,
  state: RuleWorkspace,
  id: string,
  name: string,
  action = "allow",
  source = ["builtin:any-address"],
) {
  const res = await page.request.put(origin + "/api/rules/" + id, {
    headers: { origin },
    data: {
      token: state.token,
      verb: "create",
      rule: {
        id,
        name,
        source,
        destination: ["builtin:any-address"],
        service: ["builtin:any-service"],
        action,
        enabled: true,
        owner: { kind: "user", id: "team-ops" },
        comment: "",
        ticketReference: "INC-" + id,
      },
    },
  });
  expect(res.ok()).toBe(true);
  return (await res.json()) as RuleWorkspace;
}
const row = (page: Page, id: string) =>
  page.locator('.ag-row[row-id="' + id + '"]');

test("confirming an unchanged Reference selection preserves the revision and stored order", async ({
  page,
}) => {
  if (!process.env.DATABASE_URL)
    throw new Error("Missing reference fixture database");
  const db = openDatabase(process.env.DATABASE_URL, "migrate");
  const ids = ["z-" + randomUUID(), "a-" + randomUUID()];
  try {
    await withFixturePublicationLock(db, (transaction) =>
      transaction
        .insertInto("rule_base_value")
        .values(
          ids.map((id, i) => ({
            kind: "address",
            id,
            first_version: 0,
            end_version: null,
            value: JSON.stringify({
              kind: "ip",
              id,
              name: i ? "Alpha ref" : "Zeta ref",
              address: "192.0.2." + String(i + 1),
            }),
          })),
        )
        .execute(),
    );
    await signIn(page);
    const saved = await create(
      page,
      await workspace(page),
      "ordered",
      "Ordered references",
      "deny",
      ids,
    );
    await page.reload();
    const cell = row(page, "ordered").locator('[col-id="source"]');
    await cell.dblclick();
    const list = page.getByRole("listbox", { name: "Source" });
    await expect(list.locator("option:checked")).toHaveText([
      "Alpha ref",
      "Zeta ref",
    ]);
    const done = page
      .locator(".grid-picker")
      .getByRole("button", { name: "Done" });
    await done.click();
    await expect(list).toHaveCount(0);
    const after = await workspace(page);
    expect(after.token).toBe(saved.token);
    expect(after.rules.find((r) => r.id === "ordered")?.source).toEqual(ids);
    await cell.dblclick();
    await list.selectOption([...ids, "builtin:any-address"]);
    const write = page.waitForResponse(
      (res) =>
        res.request().method() === "PUT" &&
        res.url().endsWith("/api/rules/ordered"),
    );
    await done.click();
    expect((await write).status()).toBe(200);
    expect(
      (await workspace(page)).rules.find((r) => r.id === "ordered")?.source,
    ).toEqual([...ids, "builtin:any-address"]);
  } finally {
    try {
      await withFixturePublicationLock(db, (transaction) =>
        transaction
          .deleteFrom("rule_base_value")
          .where("kind", "=", "address")
          .where("id", "in", ids)
          .execute(),
      );
    } finally {
      await db.destroy();
    }
  }
});

test("filtered selection drag, inline editing, clone and bulk actions persist in a private Change set", async ({
  page,
}) => {
  await signIn(page);
  let state = await workspace(page);
  for (const id of ["A", "B", "C", "D", "E"])
    state = await create(
      page,
      state,
      id,
      "Rule " + id,
      ["A", "C", "E"].includes(id) ? "deny" : "allow",
    );
  await page.reload();
  const deny = page.getByRole("button", { name: "Deny · 3", exact: true });
  await deny.click();
  await expect(row(page, "B")).toHaveCount(0);
  await expect(row(page, "C").locator('[col-id="number"] button')).toHaveText(
    "3",
  );
  const grid = await page.locator(".ag-root").elementHandle();
  await row(page, "C").getByRole("checkbox").check();
  await row(page, "E").getByRole("checkbox").check();
  const grip = await row(page, "C").locator(".ag-row-drag").boundingBox();
  const target = await row(page, "A").boundingBox();
  if (!grip || !target) throw new Error("Missing drag surface");
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(grip.x + grip.width / 2, target.y + target.height - 5, {
    steps: 15,
  });
  await page.mouse.up();
  await expect(row(page, "C").locator('[col-id="number"] button')).toHaveText(
    "2",
  );
  await expect(row(page, "E").locator('[col-id="number"] button')).toHaveText(
    "3",
  );
  await page
    .locator(".rule-filters")
    .getByRole("button", { name: "Disable", exact: true })
    .click();
  await expect(row(page, "C").locator('[col-id="action"]')).toHaveText(
    "deny · disabled",
  );
  await expect(row(page, "E").locator('[col-id="action"]')).toHaveText(
    "deny · disabled",
  );
  await page
    .locator(".rule-filters")
    .getByRole("button", { name: "Enable", exact: true })
    .click();
  await expect(row(page, "C").locator('[col-id="action"]')).toHaveText("deny");
  await page.getByRole("button", { name: "Clear selection" }).click();
  await deny.click();
  await row(page, "C").locator('[col-id="name"]').dblclick();
  const editor = row(page, "C").getByRole("textbox");
  await editor.fill("Scoped policy");
  await editor.press("Enter");
  await expect(row(page, "C").locator("strong")).toHaveText("Scoped policy");
  await expect(row(page, "C").locator('[col-id="name"]')).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(row(page, "E").locator('[col-id="name"]')).toBeFocused();
  await row(page, "C").locator('[col-id="action"]').dblclick();
  await row(page, "C").getByRole("combobox").click();
  await page.getByRole("option", { name: "allow", exact: true }).click();
  await expect(row(page, "C").locator('[col-id="action"]')).toHaveText("allow");
  await row(page, "C").locator('[col-id="source"]').dblclick();
  const picker = page.getByRole("listbox", { name: "Source" });
  await picker.selectOption([]);
  await page
    .locator(".grid-picker")
    .getByRole("button", { name: "Done" })
    .click();
  await expect(page.getByRole("alert")).toHaveText(
    "Select at least one entry.",
  );
  await expect(row(page, "C").locator('[col-id="source"]')).toHaveText("any");
  const search = page.getByRole("searchbox");
  await search.fill("INC-C");
  await expect(page.getByText("1 of 5 Rules")).toBeVisible();
  await row(page, "C")
    .getByRole("button", { name: "Clone", exact: true })
    .click();
  await expect(page.getByText("2 of 6 Rules")).toBeVisible();
  expect(
    await grid.evaluate((node) => node === document.querySelector(".ag-root")),
  ).toBe(true);
  state = await workspace(page);
  expect(state.rules.map((r) => r.name)).toEqual([
    "Rule A",
    "Scoped policy",
    "Scoped policy",
    "Rule E",
    "Rule B",
    "Rule D",
  ]);
  expect(state.rules[1]?.id).toBe("C");
  await row(page, "C").getByRole("checkbox").check();
  await page.getByRole("button", { name: "Move to…" }).click();
  const moveDialog = page.getByRole("dialog");
  await moveDialog.getByLabel("Rule number").fill("1");
  await moveDialog.getByRole("button", { name: "Move", exact: true }).click();
  await expect(row(page, "C").locator('[col-id="number"] button')).toHaveText(
    "1",
  );
  await page.getByRole("button", { name: "Clear selection" }).click();
  await search.fill("");
  // The context menu shares the same private selection commands.
  await row(page, "C").locator('[col-id="name"]').click({ button: "right" });
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Move to bottom" })
    .click();
  await expect(row(page, "C").locator('[col-id="number"] button')).toHaveText(
    "6",
  );
  await page.getByRole("columnheader", { name: "Name", exact: true }).click();
  await expect(row(page, "C").locator(".ag-row-drag:visible")).toHaveCount(0);
  await page.reload();
  await expect(row(page, "C").locator("strong")).toHaveText("Scoped policy");
});

test("10,000 Rules render, filter, scroll and persist an inline edit", async ({
  page,
}, info) => {
  await signIn(page);
  const initial = await create(page, await workspace(page), "perf-1", "Rule 1");
  const set = initial.changeSet;
  if (!set || !process.env.DATABASE_URL)
    throw new Error("Missing private performance fixture");
  const db = openDatabase(process.env.DATABASE_URL, "migrate");
  // Seed only this freshly signed-in editor's operation log. Every browser
  // interaction below goes through the real production bundle, REST and PG.
  try {
    await db.transaction().execute(async (trx) => {
      const owner = await trx
        .selectFrom("change_set")
        .select(["tenant_id", "owner_id"])
        .where("id", "=", set.id)
        .executeTakeFirstOrThrow();
      const first = initial.rules.find((r) => r.id === "perf-1");
      if (!first) throw new Error("Missing fixture Rule");
      for (let start = 2; start <= 10000; start += 500) {
        const entries = Array.from(
          { length: Math.min(500, 10001 - start) },
          (_, offset) => {
            const n = start + offset,
              id = "perf-" + String(n);
            return {
              set_id: set.id,
              revision: n,
              author_tenant: owner.tenant_id,
              author_id: owner.owner_id,
              verb: "create" as const,
              rule_id: id,
              value: JSON.stringify({
                ...first,
                id,
                name: "Rule " + String(n),
                ticketReference: "INC-" + String(n),
              }),
              previous_id: "perf-" + String(n - 1),
              next_id: null,
            };
          },
        );
        await trx.insertInto("rule_operation").values(entries).execute();
      }
      await trx
        .updateTable("change_set")
        .set({ revision: 10000 })
        .where("id", "=", set.id)
        .execute();
      await trx
        .updateTable("current_change_set")
        .set({ token: randomUUID() })
        .where("set_id", "=", set.id)
        .execute();
    });
  } finally {
    await db.destroy();
  }
  // Capture in-page elapsed times on the first animation frame with the
  // expected visible result. Navigation timing includes session and REST.
  await page.reload({ waitUntil: "commit" });
  const frame = async (selector: string, expected: string, start = 0) =>
    (
      await page.waitForFunction(
        ({ selector, expected, start }) => {
          const el = document.querySelector(selector);
          return el?.textContent === expected
            ? Math.round(performance.now() - start)
            : false;
        },
        { selector, expected, start },
      )
    ).jsonValue();
  const renderMs = await frame('.ag-row[row-id="perf-1"] strong', "Rule 1");
  const grid = await page.locator(".ag-root").elementHandle();
  const start = () => page.evaluate(() => performance.now());
  const search = page.getByRole("searchbox");
  const filterStart = await start();
  await search.fill("Rule 9999");
  const filterMs = await frame(
    ".table-search span",
    "1 of 10000 Rules",
    filterStart,
  );
  await expect(
    row(page, "perf-9999").locator('[col-id="number"] button'),
  ).toHaveText("9999");
  await search.fill("");
  await expect(page.getByText("10000 of 10000 Rules")).toBeVisible();
  const scrollStart = await page.locator(".ag-grid-viewport").evaluate((el) => {
    const start = performance.now();
    el.scrollTop = el.scrollHeight;
    return start;
  });
  const scrollMs = await frame(
    '.ag-row[row-id="perf-10000"] strong',
    "Rule 10000",
    scrollStart,
  );
  const rendered = await page.locator(".ag-row").count();
  expect(rendered).toBeLessThan(100);
  await row(page, "perf-10000").locator('[col-id="name"]').dblclick();
  const editor = row(page, "perf-10000").getByRole("textbox");
  await editor.fill("Verified tail Rule");
  const editStart = await start();
  await editor.press("Enter");
  const editMs = await frame(
    '.ag-row[row-id="perf-10000"] strong',
    "Verified tail Rule",
    editStart,
  );
  expect(
    await grid.evaluate((node) => node === document.querySelector(".ag-root")),
  ).toBe(true);
  expect((await workspace(page)).rules.at(-1)?.name).toBe("Verified tail Rule");
  const results = { renderMs, filterMs, scrollMs, editMs, rendered };
  console.log("10000 Rules", results);
  await info.attach("table-timings", {
    body: JSON.stringify(results),
    contentType: "application/json",
  });
});
