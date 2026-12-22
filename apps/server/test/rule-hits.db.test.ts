import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import {
  migrateJobQueue,
  refreshRuleHits,
  startInstanceWorker,
  zoneRules,
} from "@nsgfw/db";
import { AzureReadDeferred } from "@nsgfw/model/inventory";
import { sql } from "kysely";
import type { RuleHitReader } from "@nsgfw/model";
import { confirmHitBindings } from "../../../e2e/rule-hit-fixture.js";
import { withFixturePublicationLock } from "../../../e2e/fixture-publication.js";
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

it("leaves a Rule total unknown while one of its Environments has no measurement", async () => {
  const { remote, emitted, deployed } = await hitsFixture();
  const second = randomUUID();
  await sql`insert into environment
    select (jsonb_populate_record(e,jsonb_build_object('id',${second}::text,'name','Second'))).*
    from environment e where id=${zone.environmentId}`.execute(db);
  await withFixturePublicationLock(db, (trx) =>
    sql`update rule_base_value
      set value=jsonb_set(value,'{environmentId}',to_jsonb(${second}::text))
      where kind='zone' and id=${remote.id}`.execute(trx),
  );
  const inRemote = (value: (typeof deployed)[number]) =>
    value.zoneId === remote.id;
  const published = new Date("2026-11-20T08:00:00Z");
  await confirmHitBindings(
    db,
    options.tenantId,
    zone.environmentId,
    1,
    published,
    published,
    deployed.filter((value) => !inRemote(value)),
  );
  // The Rule local-a is also on the Managed NSG of the second Environment.
  await confirmHitBindings(
    db,
    options.tenantId,
    second,
    2,
    published,
    published,
    deployed
      .filter(inRemote)
      .map((value) =>
        "managedNsgId" in value
          ? { ...value, inbound: [...value.inbound, emitted] }
          : value,
      ),
  );

  const admin = await session("root");
  const editorId = randomUUID();
  const editor = await session(editorId, false);
  const granted = await app.inject({
    method: "PUT",
    url: "/api/access/assignments",
    headers: { origin },
    cookies: admin,
    payload: {
      scope: "zone:" + zone.id,
      kind: "user",
      principalId: editorId,
      role: "editor",
    },
  });
  expect(granted.statusCode, granted.body).toBe(204);

  const seen = "2026-11-28T09:00:00.000Z";
  const measured = (aclGroup: string, count: number, complete = true) =>
    Promise.resolve({
      completeGroups: complete ? [aclGroup.toLowerCase()] : [],
      rows: [
        {
          workspace: "alpha",
          aclGroup,
          aclRule: "userrule_" + emitted.name,
          count,
          oldest: seen,
          newest: seen,
          intervalStart: seen,
          intervalEnd: seen,
        },
      ],
    });
  let readSecond = (): ReturnType<RuleHitReader> =>
    Promise.reject(new Error("Azure read failed."));
  const run = (now: string) =>
    refreshRuleHits(
      db,
      options.tenantId,
      "tool",
      (targets) =>
        targets.some((t) => t.managedNsgId === remote.managedNsgId)
          ? readSecond()
          : measured(zone.managedNsgId, 5),
      () => new Date(now),
    );
  const count = async (cookies: Cookies, rule = "local-a") => {
    const hit = (await readHits(cookies))?.[rule];
    return hit ? hit.count : hit;
  };

  // The second Environment was never measured. Rules outside it keep their
  // total, and the editor, who cannot read its Zone, sees no trace of it.
  await run("2026-11-28T10:00:00Z");
  expect(await count(admin)).toBeNull();
  expect(await count(admin, "local-b")).toBe(0);
  expect(await count(editor)).toBe(5);

  readSecond = () => measured(remote.managedNsgId, 999);
  await run("2026-11-28T11:00:00Z");
  expect(await count(admin)).toBe(1004);
  // A later failure keeps the measurement.
  readSecond = () => Promise.reject(new Error("Azure read failed."));
  await run("2026-11-28T12:00:00Z");
  expect(await count(admin)).toBe(1004);
  // The reader left the Zone out because its subnet is gone.
  readSecond = () => Promise.resolve({ completeGroups: [], rows: [] });
  await run("2026-11-28T13:00:00Z");
  expect(await count(admin)).toBeNull();

  readSecond = () => measured(remote.managedNsgId, 5, false);
  await run("2026-11-28T14:00:00Z");
  expect(await count(admin)).toBe(10);
  // Another hits window discards the measurement of the second Environment.
  await db
    .updateTable("environment")
    .set({ hits_window_days: 7 })
    .where("id", "=", second)
    .execute();
  expect(await count(admin)).toBeNull();
  expect(await count(editor)).toBe(5);

  // All query slots are taken: the next sweep has to read, not wait an hour.
  await db.transaction().execute(async (trx) => {
    await sql`select pg_advisory_xact_lock(1314080592,slot) from generate_series(0,4) slot`.execute(
      trx,
    );
    await run("2026-11-28T14:01:00Z");
  });
  expect(await count(admin)).toBeNull();
  await run("2026-11-28T14:02:00Z");
  expect(await count(admin)).toBe(10);
}, 30000);

// The Rule local-a, deployed in the home Zone and in the remote Zone.
async function sharedRuleFixture() {
  const { remote, emitted, deployed } = await hitsFixture();
  const seen = "2026-11-28T09:00:00.000Z";
  const targets: string[][] = [];
  return {
    remote,
    emitted,
    targets,
    values: deployed.map((value) =>
      "managedNsgId" in value && value.managedNsgId === remote.managedNsgId
        ? { ...value, inbound: [...value.inbound, emitted] }
        : value,
    ),
    remotePolicy: deployed.find(
      (value) =>
        "managedNsgId" in value && value.managedNsgId === remote.managedNsgId,
    ),
    run: (now: string) =>
      refreshRuleHits(
        db,
        options.tenantId,
        "tool",
        (zones) => {
          targets.push(zones.map((z) => z.managedNsgId).sort());
          return Promise.resolve({
            completeGroups: zones.map((z) => z.managedNsgId.toLowerCase()),
            rows: zones.map((z) => ({
              workspace: "alpha",
              aclGroup: z.managedNsgId,
              aclRule: emitted.name,
              count: z.managedNsgId === remote.managedNsgId ? 999 : 5,
              oldest: seen,
              newest: seen,
              intervalStart: seen,
              intervalEnd: seen,
            })),
          });
        },
        () => new Date(now),
      ),
  };
}

async function localHits(cookies: Cookies) {
  return (await readHits(cookies))?.["local-a"]?.count ?? null;
}

async function zoneEditor(admin: Cookies) {
  const principalId = randomUUID();
  const editor = await session(principalId, false);
  const granted = await app.inject({
    method: "PUT",
    url: "/api/access/assignments",
    headers: { origin },
    cookies: admin,
    payload: {
      scope: "zone:" + zone.id,
      kind: "user",
      principalId,
      role: "editor",
    },
  });
  expect(granted.statusCode, granted.body).toBe(204);
  return editor;
}

it("keeps the hits of a re-homed Zone in the total of its Rules", async () => {
  const { remote, values, run } = await sharedRuleFixture();
  const second = randomUUID();
  await sql`insert into environment
    select (jsonb_populate_record(e,jsonb_build_object('id',${second}::text,'name','Second'))).*
    from environment e where id=${zone.environmentId}`.execute(db);
  const published = new Date("2026-11-20T08:00:00Z");
  const confirm = (environment: string, version: number, at: Date) =>
    confirmHitBindings(
      db,
      options.tenantId,
      environment,
      version,
      at,
      at,
      version === 1 ? values : [],
    );
  await confirm(zone.environmentId, 1, published);
  const admin = await session("root");
  const editor = await zoneEditor(admin);
  await run("2026-11-28T10:00:00Z");
  expect(await localHits(admin)).toBe(1004);
  // The other Environment had its hourly sweep before the Zone arrived.
  // resolve_inventory_flag moves the Deployed state but not the write history.
  await confirm(second, 2, new Date("2026-11-28T10:05:00Z"));
  await withFixturePublicationLock(db, async (trx) => {
    await sql`with left_zone as (
      update rule_base_value set end_version=2 where kind='zone' and id=${remote.id} and end_version is null returning *
    ) insert into rule_base_value(kind,id,first_version,value)
      select kind,id,2,jsonb_set(value,'{environmentId}',to_jsonb(${second}::text)) from left_zone`.execute(
      trx,
    );
    await sql`update deployed_state set environment_id=${second}
      where lower(resource_id) in (${remote.subnetId.toLowerCase()},${remote.managedNsgId.toLowerCase()})`.execute(
      trx,
    );
  });
  expect(await localHits(admin)).toBeNull();
  expect(await localHits(editor)).toBe(5);

  await run("2026-11-28T11:00:00Z");
  expect(await localHits(admin)).toBe(1004);
  expect(await localHits(editor)).toBe(5);
}, 30000);

it("leaves a Rule total unknown while the writes of a Zone cannot date its Rules", async () => {
  const { remote, remotePolicy, values, targets, run } =
    await sharedRuleFixture();
  const published = new Date("2026-10-20T08:00:00Z");
  if (!remotePolicy) throw new Error("Missing fixture policy");
  await confirmHitBindings(
    db,
    options.tenantId,
    zone.environmentId,
    1,
    published,
    published,
    values.map((value) =>
      "managedNsgId" in value && value.managedNsgId === remote.managedNsgId
        ? remotePolicy
        : value,
    ),
  );
  const admin = await session("root");
  const editor = await zoneEditor(admin);
  await run("2026-11-28T10:00:00Z");
  expect(await localHits(admin)).toBe(5);

  // A later write brings the Rule to the remote Zone with an unknown outcome.
  const attempted = new Date("2026-11-10T08:00:00Z");
  await confirmHitBindings(
    db,
    options.tenantId,
    zone.environmentId,
    2,
    attempted,
    attempted,
    values.filter(
      (value) =>
        "managedNsgId" in value && value.managedNsgId === remote.managedNsgId,
    ),
  );
  const outcome = (status: string) =>
    sql`update arm_resource_write set status=${status},attempts=1,confirmed_at=null where version=2`.execute(
      db,
    );
  await outcome("uncertain");
  await sql`update deployed_state set value=${JSON.stringify(remotePolicy)}::jsonb
    where lower(resource_id)=${remote.managedNsgId.toLowerCase()}`.execute(db);
  await run("2026-11-28T11:00:00Z");
  expect(await localHits(admin)).toBeNull();
  expect(await localHits(editor)).toBe(5);

  // The Rule is deployed, and the last attempt on the NSG failed before the
  // hits window. No time in the window belongs to a known policy.
  await outcome("failed");
  await sql`update deployed_state set value=w.engine_value from arm_resource_write w
    where w.version=2 and lower(deployed_state.resource_id)=lower(w.resource_id)`.execute(
    db,
  );
  await db
    .updateTable("environment")
    .set({ hits_window_days: 7 })
    .where("id", "=", zone.environmentId)
    .execute();
  await run("2026-11-28T12:00:00Z");
  expect(targets.at(-1)).toEqual([zone.managedNsgId]);
  expect(await localHits(admin)).toBeNull();
  expect(await localHits(editor)).toBe(5);

  // An earlier release stored no entry for such a Zone.
  await sql`update environment_rule_hits set result=(select jsonb_agg(entry)
    from jsonb_array_elements(result) entry where entry->'zone'->>'id'<>${remote.id})`.execute(
    db,
  );
  expect(await localHits(admin)).toBeNull();
  expect(await localHits(editor)).toBe(5);
}, 30000);

it("dates an adopted association from its Import when an older write exists", async () => {
  const { remote, values, run } = await sharedRuleFixture();
  const published = new Date("2026-11-01T08:00:00Z");
  await confirmHitBindings(
    db,
    options.tenantId,
    zone.environmentId,
    1,
    published,
    published,
    values,
  );
  // An earlier Zone on the same subnet wrote the association. The current Zone
  // adopted it in place, so no subnet write followed.
  await sql`update arm_resource_write set engine_value=jsonb_set(engine_value,'{zoneId}','"earlier"')
    where kind='associateSubnet' and lower(resource_id)=${remote.subnetId.toLowerCase()}`.execute(
    db,
  );
  const adopted = new Date("2026-11-20T08:00:00Z");
  await confirmHitBindings(
    db,
    options.tenantId,
    zone.environmentId,
    2,
    adopted,
    adopted,
    values.filter(
      (value) =>
        "managedNsgId" in value && value.managedNsgId === remote.managedNsgId,
    ),
  );
  const admin = await session("root");
  await run("2026-11-28T10:00:00Z");
  expect(await localHits(admin)).toBeNull();
  // The Import can precede a re-home of the Zone.
  const imported = { ...remote, environmentId: randomUUID() };
  await sql`insert into zone_operation(set_id,revision,author_tenant,author_id,zone_id,verb,value,pins)
    select set_id,1,s.tenant_id,s.owner_id,${remote.id},'onboard',${JSON.stringify(imported)}::jsonb,
      ${JSON.stringify({ import: { disposition: "adopt", nsgId: remote.managedNsgId } })}::jsonb
    from version_commit v join change_set s on s.id=v.set_id where number=2`.execute(
    db,
  );
  await run("2026-11-28T11:00:00Z");
  expect(await localHits(admin)).toBe(1004);
}, 30000);
