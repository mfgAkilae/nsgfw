import { expect, it } from "vitest";
import {
  ruleOperations,
  objectOperations,
  saveNetworkRead,
  type Resolution,
  type readConflicts,
} from "@nsgfw/db";
import { anyAddress, anyService, type Rule } from "@nsgfw/model";
import type { ZoneProposal } from "@nsgfw/model/inventory";
import { onboardingFixture, vnetId } from "../../../e2e/onboarding-fixture.js";
import type { RuleWorkspace } from "../../web/src/rule-api.js";
import {
  app,
  replica,
  db,
  origin,
  envId,
  zone,
  session,
  post,
  type Cookies,
} from "./publication-fixture.js";

type Report = NonNullable<Awaited<ReturnType<typeof readConflicts>>>;
const baseRule = (id: string, action: "allow" | "deny" = "allow"): Rule => ({
  id,
  name: id,
  action,
  source: [zone.id],
  destination: [anyAddress.id],
  service: [anyService.id],
  owner: { kind: "user", id: "a" },
  enabled: true,
  comment: "",
  ticketReference: "",
});
async function workspace(cookies: Cookies) {
  return (
    await app.inject({ url: "/api/rule-base", cookies })
  ).json<RuleWorkspace>();
}
async function edit(
  cookies: Cookies,
  url: string,
  payload: Record<string, unknown>,
  method: "PUT" | "POST" | "DELETE" = "PUT",
) {
  const token = (await workspace(cookies)).token;
  const response = await app.inject({
    url,
    cookies,
    method,
    headers: { origin },
    payload: { ...payload, token },
  });
  expect(response.statusCode, response.body).toBe(200);
  return response.json<RuleWorkspace>();
}
const rule = (cookies: Cookies, r: Rule, verb: "create" | "edit") =>
  edit(cookies, "/api/rules/" + r.id, { verb, rule: r });
const action = (cookies: Cookies, verb: string, ids: string[], rest = {}) =>
  edit(cookies, "/api/rules/actions", { verb, ids, ...rest }, "POST");
async function policy(cookies: Cookies) {
  const result = await app.inject({
    cookies,
    method: "PUT",
    url: "/api/instance/approval",
    headers: { origin },
    payload: { level: "none" },
  });
  expect(result.statusCode).toBe(204);
}
async function ready(cookies: Cookies) {
  const summary = async () =>
    (
      await app.inject({ cookies, url: "/api/change-sets/current/preview" })
    ).json<{
      revision: number;
      token: string;
      setId: string;
      summary: { status: string } | null;
    }>();
  await expect
    .poll(async () => (await summary()).summary?.status, {
      timeout: 12000,
      interval: 80,
    })
    .toBe("ready");
  const { revision, token, setId } = await summary();
  return { revision, token, setId, description: "Test publication" };
}
async function commit(cookies: Cookies) {
  const request = await ready(cookies);
  const response = await post(replica, cookies, request);
  expect(response.statusCode, response.body).toBe(201);
  return response.json<{ number: number }>().number;
}
async function report(cookies: Cookies) {
  return (
    await app.inject({ url: "/api/change-sets/current/conflicts", cookies })
  ).json<Report>();
}
function firstConflict(r: Report) {
  const conflict = r.conflicts[0];
  if (!conflict) throw new Error("Expected a Rebase conflict");
  return conflict;
}
const resolve = (
  cookies: Cookies,
  r: Report,
  id: string,
  choice: Resolution["choice"],
  value?: unknown,
) =>
  app.inject({
    url: "/api/change-sets/current/conflicts/" + id,
    method: "POST",
    cookies,
    headers: { origin },
    payload: {
      revision: r.revision,
      token: r.token,
      choice,
      ...(value !== undefined && { value }),
    },
  });
const warning = async (cookies: Cookies, kind: string, id: string) =>
  (
    await app.inject({
      url:
        "/api/change-sets/overlap?" +
        new URLSearchParams({ kind, id }).toString(),
      cookies,
    })
  ).json<unknown>();
const diff = async (cookies: Cookies, from: number, to: number) =>
  (
    await app.inject({
      url: "/api/versions/compare?from=" + String(from) + "&to=" + String(to),
      cookies,
    })
  ).json<{
    changes: { kind: string; id: string; before: unknown; after: unknown }[];
  }>();
it("detects reverted writes, retains unresolved choices over later Versions and publishes only effective operations", async () => {
  const a = await session("alpha"),
    b = await session("beta"),
    guest = await session("visitor");
  await policy(a);
  const r = baseRule("shared");
  await rule(a, r, "create");
  await commit(a);
  await rule(b, { ...r, comment: "private draft" }, "edit");
  const prior = await ready(b);
  const artifact =
    "/api/change-sets/" + prior.setId + "/previews/" + String(prior.revision);
  const original = (await app.inject({ url: artifact, cookies: b })).body;
  expect(await warning(a, "rule", r.id)).toEqual({ touched: true });
  expect(await warning(b, "rule", r.id)).toEqual({ touched: false });
  expect((await workspace(a)).rules).toEqual([r]);
  await rule(a, { ...r, name: "temporary" }, "edit");
  await rule(a, r, "edit");
  await commit(a);
  const first = await report(b);
  expect(first.conflicts).toHaveLength(1);
  const f = firstConflict(first);
  expect(f).toMatchObject({
    kind: "rule",
    base: r,
    theirs: r,
    ours: { comment: "private draft" },
    base_version: 1,
    theirs_version: 2,
    committer: "Editor alpha",
  });
  expect(
    (await diff(a, 1, 2)).changes.filter((v) => v.kind === "rule"),
  ).toEqual([]);
  expect((await post(app, b, await ready(b))).json()).toEqual({
    reason: "unresolvedConflicts",
  });
  expect(await report(guest)).toBeNull();
  expect((await resolve(guest, first, f.id, "theirs")).statusCode).toBe(404);
  await rule(a, baseRule("independent"), "create");
  await commit(a);
  const current = await report(b);
  expect(current.revision).toBeGreaterThan(first.revision);
  expect(current.conflicts).toEqual(first.conflicts);
  expect((await resolve(b, first, f.id, "ours")).statusCode).toBe(409);
  expect((await resolve(b, current, f.id, "theirs")).statusCode).toBe(204);
  expect((await report(b)).conflicts).toEqual([]);
  expect((await workspace(b)).rules).toEqual((await workspace(a)).rules);
  expect(await ruleOperations(db, prior.setId)).toEqual([]);
  expect((await app.inject({ url: artifact, cookies: b })).body).toBe(original);
  const archived = await db
    .selectFrom("superseded_operation")
    .select("operation")
    .where("set_id", "=", prior.setId)
    .execute();
  expect(new Set(archived.map((r) => r.operation.author_id))).toEqual(
    new Set(["beta"]),
  );
  await rule(b, baseRule("fresh"), "create");
  expect(await commit(b)).toBe(4);
  expect(
    (await diff(a, 3, 4)).changes
      .filter((v) => v.kind === "rule")
      .map((v) => v.id),
  ).toEqual(["fresh"]);
  const undo = await app.inject({
    url: "/api/versions/4/revert",
    cookies: a,
    method: "POST",
    headers: { origin },
    payload: { head: 4, zoneIds: [] },
  });
  expect(undo.statusCode, undo.body).toBe(201);
  expect((await workspace(a)).rules.map((r) => r.id)).toEqual([
    "shared",
    "independent",
  ]);
}, 30000);

it("restores or edits deleted entities and keeps a delete chosen against a concurrent edit", async () => {
  const a = await session("alpha"),
    b = await session("beta");
  await policy(a);
  const r = baseRule("shared");
  const object = {
    kind: "ip",
    id: "addr",
    name: "Address",
    address: "192.0.2.1",
  };
  const obj = (c: Cookies, v: unknown, verb: string) =>
    edit(c, "/api/objects/addresses/addr", { object: v, verb });
  await rule(a, r, "create");
  await obj(a, object, "create");
  await commit(a);
  await rule(b, { ...r, name: "B" }, "edit");
  await obj(b, { ...object, name: "Edited address" }, "edit");
  expect(await warning(a, "object", "addr")).toEqual({ touched: true });
  await action(a, "delete", [r.id]);
  await edit(a, "/api/objects/addresses/addr", {}, "DELETE");
  await commit(a);
  let current = await report(b);
  expect(current.conflicts.map((c) => c.kind)).toEqual(["object", "rule"]);
  expect(
    (await resolve(b, current, firstConflict(current).id, "ours")).statusCode,
  ).toBe(204);
  current = await report(b);
  const edited = { ...r, name: "Chosen whole Rule", action: "deny" as const };
  expect(
    (await resolve(b, current, firstConflict(current).id, "edit", edited))
      .statusCode,
  ).toBe(204);
  expect((await workspace(b)).rules).toEqual([edited]);
  expect(
    (await objectOperations(db, current.setId)).map((o) => o.verb),
  ).toEqual(["create"]);
  expect((await ruleOperations(db, current.setId)).map((o) => o.verb)).toEqual([
    "create",
  ]);
  await commit(b);
  expect(
    (await diff(a, 2, 3)).changes.filter((c) => c.kind === "rule"),
  ).toEqual([expect.objectContaining({ change: "added", after: edited })]);
  await action(b, "delete", [r.id]);
  await rule(a, { ...edited, comment: "other field" }, "edit");
  await commit(a);
  current = await report(b);
  expect(current.conflicts[0]).toMatchObject({
    ours: null,
    theirs: { comment: "other field" },
  });
  expect(
    (await resolve(b, current, firstConflict(current).id, "ours")).statusCode,
  ).toBe(204);
  expect((await workspace(b)).rules).toEqual([]);
  await commit(b);
  expect(
    (await diff(a, 4, 5)).changes.filter((c) => c.kind === "rule"),
  ).toEqual([
    expect.objectContaining({
      change: "removed",
      before: { ...edited, comment: "other field" },
    }),
  ]);
}, 30000);

it("places Rules against overlapping opposite actions, with whole Rule edits surviving the move", async () => {
  const a = await session("alpha"),
    b = await session("beta");
  await policy(a);
  const first = baseRule("first"),
    middle = baseRule("middle"),
    last = baseRule("last", "deny");
  for (const r of [first, middle, last]) await rule(a, r, "create");
  await commit(a);
  await action(b, "move", ["first"], { target: "middle", side: "after" });
  await action(a, "move", ["last"], { target: "middle", side: "before" });
  await rule(a, { ...first, comment: "survives position changes" }, "edit");
  await commit(a);
  const current = await report(b);
  expect(current.conflicts).toHaveLength(1);
  expect(current.conflicts[0]).toMatchObject({
    kind: "position",
    entity_id: "first",
    peer: "last",
    base: true,
    theirs: true,
    ours: true,
  });
  expect(
    (await resolve(b, current, firstConflict(current).id, "above")).statusCode,
  ).toBe(204);
  expect((await workspace(b)).rules.map((r) => r.id)).toEqual([
    "first",
    "last",
    "middle",
  ]);
  expect((await workspace(b)).rules[0]?.comment).toBe(
    "survives position changes",
  );
  await commit(b);
  expect(
    (await diff(a, 2, 3)).changes.filter((c) => c.kind === "rule"),
  ).toEqual([]);
}, 20000);

it.each(["ours", "theirs"] as const)(
  "recognizes concurrent onboarding and publishes the selected Zone and pins (%s)",
  async (choice) => {
    const a = await session("zone-alpha"),
      b = await session("zone-beta");
    await policy(a);
    await db
      .updateTable("environment")
      .set({
        nsg_pattern: "edge-{subnet}",
        resource_group_pattern: "{vnetResourceGroup}",
      })
      .where("id", "=", envId)
      .execute();
    await saveNetworkRead(db, envId, 1, onboardingFixture());
    const subnetId = vnetId + "/subnets/blue";
    async function onboard(c: Cookies, name: string) {
      const p = (
        await app.inject({
          cookies: c,
          url:
            "/api/zones/onboarding?" +
            new URLSearchParams({ subnetId, environmentId: envId }).toString(),
        })
      ).json<ZoneProposal>();
      return edit(
        c,
        "/api/zones/onboarding",
        {
          subnetId,
          environmentId: envId,
          name,
          proposalKey: p.proposalKey,
          egressPosture: "strict",
          includeDns: false,
        },
        "POST",
      );
    }
    const x = await onboard(a, "First name");
    expect(await warning(b, "zone", subnetId)).toEqual({ touched: true });
    await onboard(b, "Private name");
    await commit(a);
    const current = await report(b);
    expect(current.conflicts).toHaveLength(1);
    expect(current.conflicts[0]).toMatchObject({
      kind: "zone",
      base: null,
      theirs: { name: "First name" },
      ours: { name: "Private name" },
    });
    expect(
      (await workspace(b)).zones.filter((z) => z.subnetId === subnetId),
    ).toHaveLength(1);
    expect(
      (await resolve(b, current, firstConflict(current).id, choice)).statusCode,
    ).toBe(204);
    if (choice === "ours") {
      const zoneId = firstConflict(current).entity_id;
      const revert = await app.inject({
        url: "/api/versions/1/revert",
        method: "POST",
        cookies: a,
        headers: { origin },
        payload: { head: 1, zoneIds: [zoneId] },
      });
      expect(revert.statusCode, revert.body).toBe(201);
      await commit(b);
      expect(
        (await diff(b, 1, 2)).changes.filter((c) => c.kind === "zone"),
      ).toMatchObject([
        { after: { name: "Private name" }, before: { name: "First name" } },
      ]);
      const removal = await report(a);
      expect(firstConflict(removal)).toMatchObject({
        ours: null,
        theirs: { name: "Private name" },
      });
      expect(
        (await resolve(a, removal, firstConflict(removal).id, "ours"))
          .statusCode,
      ).toBe(204);
      await commit(a);
      expect(
        (await diff(b, 2, 3)).changes.filter((c) => c.kind === "zone"),
      ).toMatchObject([{ change: "removed", id: zoneId }]);
      return;
    }
    expect(new Set((await workspace(b)).zones)).toEqual(new Set(x.zones));
    expect(
      await db
        .selectFrom("zone_operation")
        .selectAll()
        .where("set_id", "=", current.setId)
        .execute(),
    ).toEqual([]);
    await commit(b);
    expect(
      (await diff(a, 1, 2)).changes.filter((c) => c.kind === "zone"),
    ).toEqual([]);
  },
  20000,
);

it("rebases a parked set and serializes first edits with publication across replicas", async () => {
  const a = await session("publisher"),
    b = await session("first-writer"),
    parked = await session("parked");
  await policy(a);
  await rule(a, baseRule("published"), "create");
  const publishing = await ready(a);
  const original = await rule(parked, baseRule("parked"), "create");
  if (!original.changeSet) throw new Error("Expected parked draft");
  await db
    .updateTable("current_change_set")
    .set({ set_id: null })
    .where("set_id", "=", original.changeSet.id)
    .execute();
  const { token } = await workspace(b);
  const write = () =>
    replica.inject({
      url: "/api/rules/first",
      cookies: b,
      method: "PUT",
      headers: { origin },
      payload: { verb: "create", token, rule: baseRule("first") },
    });
  let locked: () => void = () => {},
    unlock: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    locked = resolve;
  });
  const release = new Promise<void>((resolve) => {
    unlock = resolve;
  });
  const blocker = db.transaction().execute(async (trx) => {
    await trx
      .selectFrom("user_preferences")
      .select("object_id")
      .where("object_id", "=", "first-writer")
      .forUpdate()
      .executeTakeFirstOrThrow();
    locked();
    await release;
  });
  await held;
  const writing = write().then((r) => r.statusCode);
  let publication;
  try {
    await expect
      .poll(
        async () => {
          try {
            await db
              .transaction()
              .execute((trx) =>
                trx
                  .selectFrom("instance_commit_policy")
                  .select("singleton")
                  .forUpdate()
                  .noWait()
                  .execute(),
              );
            return false;
          } catch (e) {
            if (e instanceof Error && "code" in e && e.code === "55P03")
              return true;
            throw e;
          }
        },
        { interval: 20 },
      )
      .toBe(true);
    publication = post(app, a, publishing).then((r) => r.statusCode);
  } finally {
    unlock();
    await blocker;
  }
  expect(await writing).toBe(200);
  expect(await publication).toBe(201);
  expect((await workspace(b)).changeSet).toMatchObject({ baseVersion: 1 });
  const saved = await db
    .selectFrom("change_set")
    .select(["base_version", "revision"])
    .where("id", "=", original.changeSet.id)
    .executeTakeFirstOrThrow();
  expect(saved.base_version).toBe(1);
  expect(saved.revision).toBeGreaterThan(original.changeSet.revision);
  expect((await write()).statusCode).toBe(409);
}, 20000);

it("reapplies a whole Object from theirs after a private delete and retains only the resulting edit", async () => {
  const a = await session("publisher"),
    b = await session("editor");
  await policy(a);
  const url = "/api/objects/services/service";
  const original = {
    id: "service",
    kind: "service",
    name: "Service",
    protocol: "icmp",
  };
  await edit(a, url, { verb: "create", object: original });
  await commit(a);
  await edit(b, url, {}, "DELETE");
  await edit(a, url, { verb: "edit", object: { ...original, name: "Theirs" } });
  await commit(a);
  const current = await report(b),
    f = firstConflict(current),
    value = { ...original, name: "Reviewed" };
  expect(f).toMatchObject({ ours: null, theirs: { name: "Theirs" } });
  expect((await resolve(b, current, f.id, "edit", value)).statusCode).toBe(204);
  expect(
    (await objectOperations(db, current.setId)).map((o) => [o.verb, o.value]),
  ).toEqual([["edit", value]]);
  await commit(b);
  expect(
    (await diff(a, 2, 3)).changes.filter((c) => c.kind === "service"),
  ).toMatchObject([{ before: { name: "Theirs" }, after: value }]);
}, 20000);
