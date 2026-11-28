import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import {
  migrateJobQueue,
  refreshRuleHits,
  startInstanceWorker,
  zoneRules,
} from "@nsgfw/db";
import type { RuleHitReader } from "@nsgfw/model";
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
  const read = vi.fn<RuleHitReader>().mockResolvedValue({
    completeGroups: [zone.managedNsgId, remote.managedNsgId],
    rows: [
      {
        aclGroup: zone.managedNsgId,
        aclRule: "UserRule_" + emitted.name,
        count: 23,
        oldest: seen,
        newest: seen,
      },
      {
        aclGroup: remote.managedNsgId,
        aclRule: emitted.name,
        count: 999,
        oldest: seen,
        newest: seen,
      },
    ],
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
        expect((await get(editor)).ruleHits).toMatchObject(
          {
            "local-a": {
              count: 23,
              checkedAt: now.toISOString(),
              newest: seen,
            },
            "local-b": { count: 0 },
          },
          { timeout: 8000 },
        );
      },
      { timeout: 8000 },
    );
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
    await edit(editor, "private-hits", "Private draft", "create", {}, false);
    expect((await get(editor)).ruleHits?.["private-hits"]).toBeNull();
    expect((await get(admin)).ruleHits?.["private-hits"]).toBeUndefined();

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

    expect((await grant("DELETE")).statusCode).toBe(204);
    expect(
      (await app.inject({ url: "/api/rule-base", cookies: editor })).statusCode,
    ).toBe(403);
  } finally {
    await stop?.();
    await root.schema.dropSchema(queueSchema).cascade().execute();
  }
}, 20000);
