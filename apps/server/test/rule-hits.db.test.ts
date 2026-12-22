import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import {
  migrateJobQueue,
  refreshRuleHits,
  startInstanceWorker,
  zoneRules,
} from "@nsgfw/db";
import { AzureReadDeferred } from "@nsgfw/model/inventory";
import type { RuleHitReader } from "@nsgfw/model";
import { confirmHitBindings } from "../../../e2e/rule-hit-fixture.js";
import { seedCoverage } from "../../../e2e/coverage-fixture.js";
import {
  address,
  app,
  db,
  edit,
  options,
  origin,
  restartServer,
  root,
  schema,
  session,
  zone,
  type Cookies,
} from "./publication-fixture.js";
import type { RuleWorkspace } from "../../web/src/rule-api.js";

it("keeps hourly scoped hits through worker and API restarts, and distinguishes zero from missing data", async () => {
  const remote = await seedCoverage(db, zone);
  const access = { instance: true, grants: [], canReadZone: () => true };
  const detail = await zoneRules(db, options.tenantId, access, zone.id);
  const emitted = detail?.directions?.inbound.find(
    ({ origin }) => origin.kind === "rule" && origin.ruleId === "local-a",
  );
  if (!emitted) throw new Error("Missing fixture Rule");
  const deployed = await db
    .selectFrom("deployed_state")
    .select("value")
    .execute();
  const homePolicy = deployed
    .map(({ value }) => value)
    .find(
      (value) =>
        "managedNsgId" in value && value.managedNsgId === zone.managedNsgId,
    );
  if (!homePolicy || !("managedNsgId" in homePolicy))
    throw new Error("Missing fixture policy");
  const startTime = new Date("2026-11-28T08:00:00Z");
  await confirmHitBindings(
    db,
    options.tenantId,
    zone.environmentId,
    1,
    startTime,
    startTime,
    deployed.map(({ value }) => {
      if (!("managedNsgId" in value)) return value;
      if (value.managedNsgId === remote.managedNsgId)
        return { ...value, inbound: [...value.inbound, emitted] };
      return {
        ...value,
        inbound: value.inbound.filter(
          ({ origin }) =>
            origin?.kind !== "rule" || origin.ruleId !== "local-b",
        ),
      };
    }),
  );
  const secondPublish = new Date("2026-11-28T08:30:00Z");
  await confirmHitBindings(
    db,
    options.tenantId,
    zone.environmentId,
    2,
    secondPublish,
    secondPublish,
    [],
  );
  await db
    .updateTable("rule_base_value")
    .set({ first_version: 2 })
    .where("id", "=", "local-b")
    .where("kind", "in", ["rule", "placement"])
    .execute();
  const admin = await session("root"),
    editorId = randomUUID(),
    editor = await session(editorId, false);
  const assignment = {
    scope: "zone:" + zone.id,
    kind: "user",
    principalId: editorId,
  };
  const grant = (method: "PUT" | "DELETE") =>
    app.inject({
      method,
      url: "/api/access/assignments",
      headers: { origin },
      cookies: admin,
      payload:
        method === "PUT" ? { ...assignment, role: "editor" } : assignment,
    });
  expect((await grant("PUT")).statusCode).toBe(204);
  await restartServer("app", { flowIdentity: "tool" });
  const get = async (cookies: Cookies) => {
    const res = await app.inject({ url: "/api/rule-base", cookies });
    expect(res.statusCode, res.body).toBe(200);
    return res.json<RuleWorkspace>();
  };
  expect((await get(editor)).ruleHits).toEqual({
    "local-a": null,
    "local-b": null,
  });
  let now = new Date("2026-11-28T10:00:00Z");
  const seen = "2026-11-28T09:00:00.000Z";
  const observation = (
    aclGroup: string,
    aclRule: string,
    count: number,
    time = seen,
    workspace = "alpha",
  ) => ({
    aclGroup,
    aclRule,
    count,
    oldest: time,
    newest: time,
    intervalStart: time,
    intervalEnd: time,
    workspace,
  });
  const local = observation(zone.managedNsgId, "UserRule_" + emitted.name, 23);
  const other = observation(
    remote.managedNsgId,
    emitted.name,
    999,
    seen,
    "beta",
  );
  const completeGroups = [zone.managedNsgId, remote.managedNsgId];
  const read = vi.fn<RuleHitReader>().mockResolvedValue({
    completeGroups,
    rows: [local, other],
  });
  const queueSchema = schema + "_hits";
  await migrateJobQueue(address.href, queueSchema);
  const run = () =>
    refreshRuleHits(db, options.tenantId, "tool", read, () => now);
  const start = () =>
    startInstanceWorker(
      address.href,
      {
        permissions: () => Promise.resolve(),
        ruleHits: run,
      },
      queueSchema,
    );
  let stop: (() => Promise<void>) | undefined;
  try {
    stop = await start();
    await vi.waitFor(
      async () => {
        expect((await get(editor)).ruleHits).toMatchObject({
          "local-a": {
            count: 23,
            checkedAt: now.toISOString(),
            newest: seen,
          },
          "local-b": null,
        });
      },
      { timeout: 8000 },
    );
    expect((await get(admin)).ruleHits?.["local-a"]).toMatchObject({
      count: 1022,
    });
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ managedNsgId: zone.managedNsgId }),
        expect.objectContaining({ managedNsgId: remote.managedNsgId }),
      ]),
      30,
      now,
    );

    await stop();
    stop = await start();
    await restartServer("app", { flowIdentity: "tool" });
    await run();
    expect(read).toHaveBeenCalledTimes(1);
    now = new Date("2026-11-28T11:00:00Z");
    read.mockRejectedValueOnce(new Error("query timed out"));
    await run();
    expect((await get(editor)).ruleHits?.["local-a"]).toMatchObject({
      count: 23,
      checkedAt: "2026-11-28T10:00:00.000Z",
    });
    const settings = await app.inject({
      method: "PATCH",
      url: "/api/environments/" + zone.environmentId + "/settings",
      cookies: admin,
      headers: { origin },
      payload: { hitsWindowDays: 7 },
    });
    expect(settings.statusCode, settings.body).toBe(204);
    expect((await get(editor)).ruleHits?.["local-a"]).toBeNull();
    read.mockResolvedValue({ rows: [], completeGroups: [zone.managedNsgId] });
    await run();
    expect(read).toHaveBeenLastCalledWith(expect.any(Array), 7, now);
    expect((await get(editor)).ruleHits?.["local-a"]).toBeNull();

    const renamed = "renamed-fixture";
    await confirmHitBindings(
      db,
      options.tenantId,
      zone.environmentId,
      3,
      new Date("2026-11-28T11:10:00Z"),
      new Date("2026-11-28T11:25:00Z"),
      [
        {
          ...homePolicy,
          inbound: homePolicy.inbound.map((rule) =>
            rule.name === emitted.name ? { ...rule, name: renamed } : rule,
          ),
        },
      ],
    );
    const recent = observation(
      zone.managedNsgId,
      renamed,
      10,
      "2026-11-28T11:40:00.000Z",
    );
    now = new Date("2026-11-28T12:00:00Z");
    read.mockResolvedValue({ rows: [local, recent, other], completeGroups });
    await run();
    expect((await get(editor)).ruleHits).toMatchObject({
      "local-a": { count: 33 },
      "local-b": { count: 0 },
    });
    now = new Date("2026-11-28T13:00:00Z");
    read.mockResolvedValue({
      rows: [local, recent, other, { ...recent, workspace: "beta" }],
      completeGroups,
    });
    await run();
    expect((await get(editor)).ruleHits?.["local-a"]).toBeNull();
    now = new Date("2026-11-28T14:00:00Z");
    const separate = observation(
      zone.managedNsgId,
      renamed,
      3,
      "2026-11-28T11:50:00.000Z",
      "beta",
    );
    read.mockResolvedValue({ rows: [local, recent, separate], completeGroups });
    await run();
    expect((await get(editor)).ruleHits?.["local-a"]).toMatchObject({
      count: 36,
    });
    now = new Date("2026-11-28T15:00:00Z");
    const duringChange = "2026-11-28T11:20:00.000Z";
    read.mockResolvedValue({
      rows: [
        local,
        recent,
        observation(zone.managedNsgId, renamed, 50, duringChange),
      ],
      completeGroups,
    });
    await run();
    expect((await get(editor)).ruleHits?.["local-a"]).toBeNull();
    now = new Date("2026-11-28T16:00:00Z");
    read.mockResolvedValue({ rows: [recent], completeGroups: [] });
    await run();
    expect((await get(editor)).ruleHits).toMatchObject({
      "local-a": { count: 10 },
      "local-b": null,
    });
    now = new Date("2026-11-28T17:00:00Z");
    read.mockRejectedValueOnce(new AzureReadDeferred("fixture retry", 7200000));
    await run();
    now = new Date("2026-11-28T18:00:00Z");
    const calls = read.mock.calls.length;
    await run();
    expect(read).toHaveBeenCalledTimes(calls);
    expect((await get(editor)).ruleHits?.["local-a"]).toMatchObject({
      count: 10,
    });

    await edit(editor, "private-hits", "Private draft", "create", {}, false);
    expect((await get(editor)).ruleHits?.["private-hits"]).toBeNull();
    expect((await get(admin)).ruleHits?.["private-hits"]).toBeUndefined();

    expect((await grant("DELETE")).statusCode).toBe(204);
    expect(
      (await app.inject({ url: "/api/rule-base", cookies: editor })).statusCode,
    ).toBe(403);
  } finally {
    await stop?.();
    await root.schema.dropSchema(queueSchema).cascade().execute();
  }
}, 20000);

// The committed fixture Rule local-a, emitted on the home Zone's Managed NSG.
async function hitsFixture() {
  const remote = await seedCoverage(db, zone);
  const access = { instance: true, grants: [], canReadZone: () => true };
  const detail = await zoneRules(db, options.tenantId, access, zone.id);
  const emitted = detail?.directions?.inbound.find(
    ({ origin }) => origin.kind === "rule" && origin.ruleId === "local-a",
  );
  if (!emitted) throw new Error("Missing fixture Rule");
  const deployed = (
    await db.selectFrom("deployed_state").select("value").execute()
  ).map(({ value }) => value);
  await restartServer("app", { flowIdentity: "tool" });
  return { remote, emitted, deployed };
}

async function readHits(cookies: Cookies) {
  const res = await app.inject({ url: "/api/rule-base", cookies });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<RuleWorkspace>().ruleHits;
}

it("counts a Rule in steady use whose first processing interval starts before the hits window", async () => {
  const { emitted, deployed } = await hitsFixture();
  const published = new Date("2026-08-01T08:00:00Z");
  await confirmHitBindings(
    db,
    options.tenantId,
    zone.environmentId,
    1,
    published,
    published,
    deployed,
  );
  // The query selects records by their end. The record at the window start,
  // 17 minutes past the hour, therefore belongs to an interval that began earlier.
  const run = (aclRule: string, count: number, hour: string) =>
    refreshRuleHits(
      db,
      options.tenantId,
      "tool",
      () =>
        Promise.resolve({
          completeGroups: [zone.managedNsgId.toLowerCase()],
          rows: [
            {
              workspace: "alpha",
              aclGroup: zone.managedNsgId,
              aclRule,
              count,
              oldest: `2026-10-29T${hour}:00:10.000Z`,
              newest: "2026-11-28T10:00:00.000Z",
              intervalStart: `2026-10-29T${hour}:00:00.000Z`,
              intervalEnd: "2026-11-28T10:00:00.000Z",
            },
          ],
        }),
      () => new Date(`2026-11-28T${hour}:17:04Z`),
    );
  const cookies = await session("root");
  await run("userrule_" + emitted.name, 42, "11");
  expect((await readHits(cookies))?.["local-a"]).toMatchObject({ count: 42 });
  // Traffic that other rules decided covers the same span and proves the zero.
  await run("defaultrule_denyallinbound", 7, "12");
  expect((await readHits(cookies))?.["local-a"]).toMatchObject({ count: 0 });
}, 20000);
