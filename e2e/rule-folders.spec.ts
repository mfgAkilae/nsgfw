import { expect, test } from "@playwright/test";
import type { RuleWorkspace } from "../apps/web/src/rule-api.js";

const origin =
  "http://127.0.0.1:" + (process.env.IDENTITY_FIXTURE_PORT ?? "18082");
test.use({ baseURL: origin, viewport: { width: 1500, height: 900 } });

for (const german of [false, true]) {
  test(
    "organizes Rules in Folders in " + (german ? "German" : "English"),
    async ({ page }) => {
      await page.goto("/");
      await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
      await page.getByRole("link", { name: "Test Rule editor" }).click();
      await expect(page.getByRole("searchbox")).toBeVisible();
      if (german)
        await page
          .getByRole("button", { name: "Deutsch", exact: true })
          .click();
      const read = async () => {
        const response = await page.request.get("/api/rule-base");
        return (await response.json()) as RuleWorkspace;
      };
      const before = await read();
      const ids = ["folder-a", "folder-b", "folder-c"] as const;
      let state = before;
      try {
        for (const id of ids) {
          const response = await page.request.put("/api/rules/" + id, {
            headers: { origin },
            data: {
              token: state.token,
              verb: "create",
              rule: {
                id,
                name: "Rule " + id,
                source: ["builtin:any-address"],
                destination: ["builtin:any-address"],
                service: ["builtin:any-service"],
                owner: { kind: "user", id: "net" },
                enabled: true,
                action: "allow",
                comment: "",
                ticketReference: "",
              },
            },
          });
          expect(response.ok(), await response.text()).toBe(true);
          state = (await response.json()) as RuleWorkspace;
        }
        await page.reload();
        const create = page.getByRole("button", {
          name: german ? "Neuer Ordner" : "New folder",
        });
        page.once("dialog", (dialog) => void dialog.accept("Traffic"));
        await create.click();
        const toggle = (name: string, closed: boolean) =>
          page.getByRole("button", {
            name:
              (german
                ? closed
                  ? "Ordner ausklappen"
                  : "Ordner einklappen"
                : closed
                  ? "Expand folder"
                  : "Collapse folder") +
              " · " +
              name,
            exact: true,
          });
        await expect(toggle("Traffic", false)).toBeVisible();
        const rule = (id: string) =>
          page.locator('.ag-row[row-id="' + id + '"]');
        for (const id of ids.slice(1))
          await rule(id).getByRole("checkbox").check();
        await page
          .getByRole("combobox", {
            name: german ? "In Ordner verschieben" : "Move to folder",
          })
          .selectOption({ label: "Traffic" });
        const folder = page
          .locator(".rule-folder")
          .filter({ hasText: "Traffic" });
        await expect(folder).toContainText(german ? "2 Regeln" : "2 Rules");
        const grip = await folder.locator(".folder-grip").boundingBox();
        const target = await rule(ids[0]).boundingBox();
        if (!grip || !target) throw new Error("Missing Folder drag surface");
        await page.mouse.move(
          grip.x + grip.width / 2,
          grip.y + grip.height / 2,
        );
        await page.mouse.down();
        await page.mouse.move(grip.x + grip.width / 2, target.y + 3, {
          steps: 18,
        });
        await page.mouse.up();
        await expect
          .poll(async () => (await read()).rules.map((rule) => rule.id))
          .toEqual([ids[1], ids[2], ids[0]]);
        const ordered = await read();
        await toggle("Traffic", false).click();
        await expect(rule(ids[1])).toHaveCount(0);
        expect((await read()).token).toBe(ordered.token);
        await page.reload();
        await expect(toggle("Traffic", true)).toBeVisible();
        await toggle("Traffic", true).click();
        await expect(
          rule(ids[2]).locator('[col-id="number"] button'),
        ).toHaveText("2");
        await page
          .getByRole("button", {
            name:
              (german ? "Ordner umbenennen" : "Rename folder") + " · Traffic",
          })
          .click();
        const name = page.getByRole("textbox", {
          name: german ? "Ordnername" : "Folder name",
        });
        await name.fill("Operations");
        await name.press("Enter");
        await expect(toggle("Operations", false)).toBeVisible();
        await page
          .getByRole("button", {
            name:
              (german ? "Ordner entfernen" : "Remove folder") + " · Operations",
          })
          .click();
        await expect(toggle("Operations", false)).toHaveCount(0);
        await expect(rule(ids[1])).toBeVisible();
        expect((await read()).ruleFolders).toEqual({});
      } finally {
        const current = await read();
        if (current.changeSet && current.changeSet.id !== before.changeSet?.id)
          expect(
            (
              await page.request.delete("/api/change-sets/current", {
                headers: { origin },
                data: { token: current.token },
              })
            ).status(),
          ).toBe(204);
        if (german)
          await page
            .getByRole("button", { name: "English", exact: true })
            .click();
      }
    },
  );
}

test("drops ticked Rules of a Folder just below a member", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
  await page.getByRole("link", { name: "Test Rule editor" }).click();
  await expect(page.getByRole("searchbox")).toBeVisible();
  const read = async () =>
    (await (await page.request.get("/api/rule-base")).json()) as RuleWorkspace;
  const headers = { origin };
  const before = await read();
  const ids = ["drop-1", "drop-2", "drop-3", "drop-4"];
  try {
    for (const id of ids) {
      const response = await page.request.put("/api/rules/" + id, {
        headers,
        data: {
          token: (await read()).token,
          verb: "create",
          rule: {
            id,
            name: "Rule " + id,
            source: ["builtin:any-address"],
            destination: ["builtin:any-address"],
            service: ["builtin:any-service"],
            owner: { kind: "user", id: "net" },
            enabled: true,
            action: "allow",
            comment: "",
            ticketReference: "",
          },
        },
      });
      expect(response.ok(), await response.text()).toBe(true);
    }
    const act = async (action: object) => {
      const response = await page.request.post("/api/folders/actions", {
        headers,
        data: { token: (await read()).token, ...action },
      });
      expect(response.ok(), await response.text()).toBe(true);
    };
    await act({ action: "create", name: "Drops" });
    const folderId = (await read()).folders?.[0]?.id;
    await act({ action: "place", folderId, ids });
    await page.reload();
    const rule = (id: string) => page.locator('.ag-row[row-id="' + id + '"]');
    const dropBelow = async (dragged: string, member: string) => {
      const grip = rule(dragged).locator(".ag-row-drag");
      const target = rule(member);
      // Trial actions wait until the rows have stopped moving.
      await grip.hover({ trial: true });
      await target.hover({ trial: true });
      const from = await grip.boundingBox();
      const to = await target.boundingBox();
      if (!from || !to) throw new Error("Missing Rule drag surface");
      const x = from.x + from.width / 2;
      await page.mouse.move(x, from.y + from.height / 2);
      await page.mouse.down();
      await page.mouse.move(x, to.y + to.height - 5, { steps: 18 });
      const [answer] = await Promise.all([
        page.waitForResponse((response) =>
          response.url().endsWith("/api/folders/actions"),
        ),
        page.mouse.up(),
      ]);
      expect(answer.request().postDataJSON()).toMatchObject({ folderId });
      expect(answer.status()).toBe(200);
      return (await read()).rules.map(({ id }) => id);
    };
    await rule("drop-2").getByRole("checkbox").check();
    await rule("drop-4").getByRole("checkbox").check();
    expect(await dropBelow("drop-4", "drop-1")).toEqual([
      "drop-1",
      "drop-2",
      "drop-4",
      "drop-3",
    ]);
    // Every later member is dragged, so the Rules go to the end of the Folder.
    await rule("drop-3").getByRole("checkbox").check();
    expect(await dropBelow("drop-4", "drop-1")).toEqual([
      "drop-1",
      "drop-2",
      "drop-4",
      "drop-3",
    ]);
    await expect(page.getByRole("alert")).toHaveCount(0);
  } finally {
    const current = await read();
    if (current.changeSet && current.changeSet.id !== before.changeSet?.id)
      expect(
        (
          await page.request.delete("/api/change-sets/current", {
            headers,
            data: { token: current.token },
          })
        ).status(),
      ).toBe(204);
  }
});
