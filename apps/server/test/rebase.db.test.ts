import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import { expandPreviewNsgs, type DraftPreview } from "@nsgfw/engine";
import {
  finishPreview,
  lockAccess,
  ruleOperations,
  objectOperations,
  saveNetworkRead,
  type Resolution,
  type readConflicts,
} from "@nsgfw/db";
import { anyAddress, anyService, type Rule } from "@nsgfw/model";
import type { ZoneProposal } from "@nsgfw/model/inventory";
import {
  importFixture,
  onboardingFixture,
  vnetId,
} from "../../../e2e/onboarding-fixture.js";
import type { RuleWorkspace } from "../../web/src/rule-api.js";
import {
  app,
  replica,
  db,
  origin,
  envId,
  tenantId,
  zone,
  session,
  post,
  approvalKey,
  type Cookies,
  addOnboardingMembership,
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

const subnetId = vnetId + "/subnets/blue";
async function prepareOnboarding() {
  await db
    .updateTable("environment")
    .set({
      nsg_pattern: "edge-{subnet}",
      resource_group_pattern: "{vnetResourceGroup}",
    })
    .where("id", "=", envId)
    .execute();
  await addOnboardingMembership();
  await saveNetworkRead(db, envId, 1, onboardingFixture());
}
async function onboard(c: Cookies, name: string, includeDns = false) {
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
      includeDns,
    },
    "POST",
  );
}

it.each(["ours", "theirs"] as const)(
  "recognizes concurrent onboarding and publishes the selected Zone and pins (%s)",
  async (choice) => {
    const a = await session("zone-alpha"),
      b = await session("zone-beta");
    await policy(a);
    await prepareOnboarding();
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
  try {
    const publication = await post(app, a, publishing);
    expect(publication.statusCode, publication.body).toBe(201);
  } finally {
    unlock();
    await blocker;
  }
  expect(await writing).toBe(409);
  const fresh = await rule(b, baseRule("first"), "create");
  expect(fresh.changeSet).toMatchObject({ baseVersion: 1 });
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

async function assertBlocked(c: Cookies, r: Report, count: number) {
  expect(r.conflicts).toHaveLength(count);
  const preview = (
    await app.inject({ cookies: c, url: "/api/change-sets/current/preview" })
  ).json<unknown>();
  expect(preview).toMatchObject({
    setId: r.setId,
    revision: r.revision,
    token: r.token,
    conflicts: count,
  });
  const blocked = await post(app, c, {
    setId: r.setId,
    revision: r.revision,
    token: r.token,
    description: "Pending choices",
  });
  expect(blocked.statusCode).toBe(409);
  expect(blocked.json()).toEqual({ reason: "unresolvedConflicts" });
}

it.each([false, true])(
  "requires a position after the other member moved, including after resolving Rule fields (entity conflict %s)",
  async (entityConflict) => {
    const a = await session("publisher"),
      b = await session("editor");
    await policy(a);
    const allow = baseRule("B");
    for (const r of [baseRule("A", "deny"), allow, baseRule("C")])
      await rule(a, r, "create");
    await commit(a);
    await action(b, "move", ["B"], { target: "C", side: "after" });
    if (entityConflict) {
      await rule(b, { ...allow, action: "deny" }, "edit");
      await rule(a, { ...allow, comment: "published Allow" }, "edit");
    }
    await action(a, "move", ["A"], { target: "B", side: "after" });
    await commit(a);
    let r = await report(b);
    if (entityConflict) {
      await assertBlocked(b, r, 1);
      expect(firstConflict(r)).toMatchObject({ kind: "rule", entity_id: "B" });
      const old = r;
      expect(
        (await resolve(b, r, firstConflict(r).id, "theirs")).statusCode,
      ).toBe(204);
      r = await report(b);
      expect(r.revision).toBeGreaterThan(old.revision);
      expect(r.token).not.toBe(old.token);
      expect(
        (await resolve(b, old, firstConflict(r).id, "above")).statusCode,
      ).toBe(409);
    }
    await assertBlocked(b, r, 1);
    expect(firstConflict(r)).toMatchObject({
      kind: "position",
      entity_id: "B",
      peer: "A",
      base: false,
      theirs: true,
      ours: false,
      base_version: 1,
      theirs_version: 2,
    });
    expect((await resolve(b, r, firstConflict(r).id, "below")).statusCode).toBe(
      204,
    );
    expect((await report(b)).conflicts).toHaveLength(0);
    expect((await workspace(b)).rules.map((r) => r.id)).toEqual([
      "A",
      "C",
      "B",
    ]);
    expect(
      (await ruleOperations(db, r.setId)).map((o) => [o.verb, o.rule_id]),
    ).toEqual([["move", "B"]]);
    expect(await commit(b)).toBe(3);
    expect(
      (await diff(a, 2, 3)).changes.filter((c) => c.kind === "rule"),
    ).toEqual([]);
    expect(
      (
        await app.inject({
          cookies: a,
          url: "/api/versions/3/revert",
          method: "POST",
          headers: { origin },
          payload: { head: 3, zoneIds: [] },
        })
      ).statusCode,
    ).toBe(201);
    expect((await workspace(a)).rules.map((r) => r.id)).toEqual([
      "B",
      "A",
      "C",
    ]);
  },
  30000,
);

it("reopens a previously confirmed pair when a later position choice reverses it", async () => {
  const a = await session("publisher"),
    b = await session("editor");
  await policy(a);
  for (const r of [
    baseRule("R"),
    baseRule("anchor"),
    baseRule("D1", "deny"),
    baseRule("D2", "deny"),
  ])
    await rule(a, r, "create");
  await commit(a);
  await action(b, "move", ["R"], { target: "anchor", side: "after" });
  await action(a, "move", ["D1", "D2"], { target: "anchor", side: "before" });
  await commit(a);
  let r = await report(b);
  await assertBlocked(b, r, 2);
  const d1 = firstConflict(r);
  expect(d1.peer).toBe("D1");
  expect((await resolve(b, r, d1.id, "above")).statusCode).toBe(204);
  r = await report(b);
  expect(firstConflict(r).peer).toBe("D2");
  expect((await resolve(b, r, firstConflict(r).id, "below")).statusCode).toBe(
    204,
  );
  r = await report(b);
  await assertBlocked(b, r, 1);
  expect(firstConflict(r)).toMatchObject({ entity_id: "R", peer: "D1" });
  expect(firstConflict(r).id).not.toBe(d1.id);
  expect((await resolve(b, r, firstConflict(r).id, "below")).statusCode).toBe(
    204,
  );
  expect(await commit(b)).toBe(3);
  expect((await workspace(a)).rules.map((r) => r.id)).toEqual([
    "D1",
    "D2",
    "R",
    "anchor",
  ]);
}, 30000);

it.each([
  ["restore", "ours"],
  ["restore", "theirs"],
  ["onboard", "ours"],
  ["onboard", "theirs"],
] as const)(
  "coalesces a competing Restore and onboarding by subnet when %s publishes first, choosing %s",
  async (first, choice) => {
    const a = await session("restorer"),
      b = await session("onboarder");
    await policy(a);
    await prepareOnboarding();
    const initial = await onboard(a, "Historical");
    const oldId = initial.zones.find((z) => z.subnetId === subnetId)?.id;
    if (!oldId) throw new Error("Missing historical Zone");
    await commit(a);
    const history = async (version: number, action: string, head: number) => {
      const resp = await app.inject({
        url: "/api/versions/" + String(version) + "/" + action,
        method: "POST",
        headers: { origin },
        cookies: a,
        payload: { head, zoneIds: [oldId] },
      });
      expect(resp.statusCode, resp.body).toBe(201);
    };
    await history(1, "revert", 1);
    await commit(a);
    await history(1, "restore", 2);
    const fresh = await onboard(b, "Fresh", true);
    const newId = fresh.zones.find((z) => z.subnetId === subnetId)?.id;
    if (!newId) throw new Error("Missing new Zone");
    expect(newId).not.toBe(oldId);
    await edit(b, "/api/objects/addresses/zone-group", {
      verb: "create",
      object: {
        id: "zone-group",
        kind: "addressGroup",
        name: "Local Zone group",
        members: [newId],
      },
    });

    const [
      publisher,
      editor,
      publishedId,
      privateId,
      publishedName,
      privateName,
    ] =
      first === "restore"
        ? ([a, b, oldId, newId, "Historical", "Fresh"] as const)
        : ([b, a, newId, oldId, "Fresh", "Historical"] as const);
    expect(await commit(publisher)).toBe(3);
    const r = await report(editor);
    await assertBlocked(editor, r, 1);
    const c = firstConflict(r);
    expect(c).toMatchObject({
      kind: "zone",
      entity_id: publishedId,
      base: null,
      theirs: { id: publishedId, name: publishedName },
      ours: { id: publishedId, name: privateName },
    });
    expect((await resolve(editor, r, c.id, choice)).statusCode).toBe(204);
    expect(
      (await workspace(editor)).zones.filter((z) => z.subnetId === subnetId),
    ).toEqual([
      expect.objectContaining({
        id: publishedId,
        name: choice === "ours" ? privateName : publishedName,
      }),
    ]);
    expect(
      (await workspace(editor)).rules.find((r) => r.name === "Fresh DNS")
        ?.source,
    ).toEqual([publishedId]);
    expect(
      (await workspace(editor)).objects.find((o) => o.id === "zone-group"),
    ).toMatchObject({ members: [publishedId] });
    const archived = await db
      .selectFrom("superseded_operation")
      .select("operation")
      .where("set_id", "=", r.setId)
      .where("kind", "=", "zone")
      .execute();
    expect(archived.map((v) => v.operation)).toContainEqual(
      expect.objectContaining({
        zone_id: privateId,
        author_id: first === "restore" ? "onboarder" : "restorer",
      }),
    );
    expect(await commit(editor)).toBe(4);
    expect(
      (await diff(publisher, 3, 4)).changes
        .filter((c) => c.kind === "zone")
        .map((c) => c.id),
    ).toEqual(choice === "ours" ? [publishedId] : []);
  },
  30000,
);

it("completes a Preview while publication rebases its open Change Set", async () => {
  const publisher = await session("publisher"),
    editor = await session("editor");
  await policy(publisher);
  await rule(publisher, baseRule("A"), "create");
  const publishing = await ready(publisher);
  await rule(editor, baseRule("B"), "create");
  const draft = await ready(editor);
  const claim = {
    set_id: draft.setId,
    revision: draft.revision,
    claim: randomUUID(),
  };
  // Keep the real computed artifact and reserve its request for the controlled
  // completion below. Other Preview workers cannot take this live lease.
  const {
    rows: [artifact],
  } = await sql<{ result: DraftPreview }>`delete from change_set_preview
    where set_id=${draft.setId} and revision=${draft.revision} returning result`.execute(
    db,
  );
  await sql`insert into preview_request(set_id,revision,due_at,claim,claim_until)
    values(${claim.set_id},${claim.revision},now(),${claim.claim},now()+interval '1 minute')`.execute(
    db,
  );
  if (!artifact) throw new Error("Missing computed Preview");
  const { publication } = await db.transaction().execute(async (preview) => {
    // finishPreview locks the current revision before consuming its request.
    await preview
      .selectFrom("change_set")
      .select("id")
      .where("id", "=", claim.set_id)
      .where("revision", "=", claim.revision)
      .forShare()
      .executeTakeFirstOrThrow();
    const {
      rows: [claimRow],
    } = await sql<{
      pid: number;
    }>`select pg_backend_pid() pid from preview_request
        where set_id=${claim.set_id} and claim=${claim.claim} for update`.execute(
      preview,
    );
    if (!claimRow) throw new Error("Preview claim missing before publication");
    const publication = Promise.resolve(post(replica, publisher, publishing));
    await vi.waitFor(
      async () => {
        const {
          rows: [activity],
        } = await sql<{ waiting: boolean }>`select exists(
          select from pg_stat_activity a where ${claimRow.pid}=any(pg_blocking_pids(a.pid))
          and a.query like 'select s.* from change_set s where %for no key update') waiting`.execute(
          db,
        );
        expect(activity?.waiting).toBe(true);
      },
      { timeout: 2500, interval: 20 },
    );
    expect(await finishPreview(preview, claim, artifact.result)).toBe(true);
    return { publication };
  });
  const published = await publication;
  expect(published.statusCode, published.body).toBe(201);
  expect((await ready(editor)).revision).toBeGreaterThan(draft.revision);
}, 30000);

it("yields publication to the preceding author-first lock order and replays exactly one receipt", async () => {
  const a = await session("publisher"),
    b = await session("other");
  await policy(a);
  await rule(a, baseRule("A"), "create");
  const request = await ready(a);
  await rule(b, baseRule("B"), "create");
  // An old publisher already owns a different open set's author. It must
  // still be able to take policy even as the new binary tries to rebase it.
  await db.transaction().execute(async (old) => {
    await old
      .selectFrom("user_preferences")
      .select("object_id")
      .where("object_id", "=", "other")
      .forUpdate()
      .executeTakeFirstOrThrow();
    const result = await post(app, a, request);
    expect(result.statusCode, result.body).toBe(503);
    expect(result.headers["retry-after"]).toBe("1");
    await old
      .selectFrom("instance_commit_policy")
      .select("singleton")
      .forUpdate()
      .noWait()
      .executeTakeFirstOrThrow();
    expect(
      await old
        .selectFrom("rule_base_version")
        .select("number")
        .where("number", ">", 0)
        .execute(),
    ).toEqual([]);
  });
  expect((await post(replica, a, request)).statusCode).toBe(201);
  const replay = await post(app, a, request);
  expect(replay.statusCode).toBe(200);
  expect(replay.json()).toEqual({ number: 1 });
  expect(
    await db
      .selectFrom("rule_base_version")
      .select("number")
      .where("number", ">", 0)
      .execute(),
  ).toEqual([{ number: 1 }]);
  expect((await workspace(b)).changeSet).toMatchObject({ baseVersion: 1 });
}, 20000);

it("audits a resolution even when another reference still needs repair after Rebase", async () => {
  const a = await session("publisher"),
    b = await session("editor");
  await policy(a);
  const object = {
    id: "temporary",
    kind: "ip",
    name: "Temporary",
    address: "192.0.2.1",
  };
  await edit(a, "/api/objects/addresses/temporary", { verb: "create", object });
  const shared = baseRule("shared");
  await rule(a, shared, "create");
  await commit(a);
  await rule(b, { ...shared, name: "private" }, "edit");
  await rule(b, { ...baseRule("dependent"), source: [object.id] }, "create");
  await edit(a, "/api/objects/addresses/temporary", {}, "DELETE");
  await rule(a, { ...shared, name: "published" }, "edit");
  await commit(a);
  const pending = await report(b);
  const conflict = firstConflict(pending);
  expect(conflict.entity_id).toBe(shared.id);
  expect((await resolve(b, pending, conflict.id, "ours")).statusCode).toBe(204);
  // Discard must audit the remaining known Scopes even with the dangling address.
  const ws = await workspace(b);
  const discard = await app.inject({
    method: "DELETE",
    url: "/api/change-sets/current",
    cookies: b,
    headers: { origin },
    payload: { token: ws.token },
  });
  expect(discard.statusCode).toBe(204);
  const events = await db
    .selectFrom("audit_entry")
    .select(["action", "scopes"])
    .where("setId", "=", pending.setId)
    .where("action", "in", [
      "rebaseChangeSet",
      "resolveConflict",
      "discardChangeSet",
    ])
    .orderBy("id")
    .execute();
  expect(events.map((e) => e.action)).toEqual([
    "rebaseChangeSet",
    "resolveConflict",
    "discardChangeSet",
  ]);
  for (const event of events) expect(event.scopes).toContain("zone:" + zone.id);
}, 20000);

it("rechecks scoped Editor access when resolving and audits only committed Rebase decisions", async () => {
  const publisher = await session("publisher");
  const editorId = randomUUID();
  let editor = await session(editorId, false);
  const scope = "zone:" + zone.id;
  const grant = async (role: "editor" | "viewer") => {
    const response = await app.inject({
      method: "PUT",
      url: "/api/access/assignments",
      cookies: publisher,
      headers: { origin },
      payload: { scope, role, principalId: editorId, kind: "user" },
    });
    expect(response.statusCode).toBe(204);
  };
  await grant("editor");
  await policy(publisher);
  const shared = baseRule("shared");
  await rule(publisher, shared, "create");
  await commit(publisher);
  await rule(editor, { ...shared, comment: "private" }, "edit");
  await rule(publisher, { ...shared, name: "published" }, "edit");
  expect(await warning(editor, "rule", shared.id)).toEqual({ touched: true });
  const publication = await ready(publisher);
  const draft = await ready(editor);
  const audit = () =>
    db
      .selectFrom("audit_entry")
      .selectAll()
      .where("setId", "=", draft.setId)
      .where("action", "in", ["rebaseChangeSet", "resolveConflict"])
      .orderBy("id")
      .execute();
  // A failed audit append rolls back the published Version and every open draft.
  await sql`alter table audit_entry add constraint reject_decision check(action <> 'rebaseChangeSet')`.execute(
    db,
  );
  expect((await post(app, publisher, publication)).statusCode).toBe(500);
  expect(await report(editor)).toMatchObject({
    revision: draft.revision,
    baseVersion: 1,
    conflicts: [],
  });
  expect(await audit()).toEqual([]);
  await sql`alter table audit_entry drop constraint reject_decision`.execute(
    db,
  );
  expect((await post(replica, publisher, publication)).statusCode).toBe(201);
  expect((await post(app, publisher, publication)).statusCode).toBe(200);
  const pending = await report(editor);
  const conflict = firstConflict(pending);
  const rebases = await audit();
  expect(rebases).toMatchObject([
    { actorId: "publisher", action: "rebaseChangeSet" },
  ]);
  expect(rebases[0]?.scopes).toContain(scope);
  expect(rebases[0]?.reason).toContain("1 open conflict");
  await grant("viewer");
  for (const method of ["GET", "HEAD"] as const)
    for (const url of [
      "/api/change-sets/current/conflicts",
      "/api/change-sets/overlap?kind=rule&id=shared",
    ])
      expect(
        (await replica.inject({ method, url, cookies: editor })).statusCode,
      ).toBe(403);
  expect((await resolve(editor, pending, conflict.id, "ours")).statusCode).toBe(
    403,
  );
  for (const revoke of ["grant", "session"]) {
    await grant("editor");
    // Admit the HTTP request as an Editor, then change access before the write lock opens.
    const { response } = await db.transaction().execute(async (trx) => {
      await lockAccess(trx, true);
      const response = resolve(editor, pending, conflict.id, "ours").then(
        (r) => r.statusCode,
      );
      await expect
        .poll(
          async () =>
            (
              await sql<{ waiting: boolean }>`select exists(
        select 1 from pg_locks where locktype='advisory' and not granted
          and database=(select oid from pg_database where datname=current_database())
          and classid=1314080582 and objid=66) as waiting`.execute(trx)
            ).rows[0]?.waiting,
          { interval: 20 },
        )
        .toBe(true);
      if (revoke === "grant")
        await sql`update scope_assignment set role='viewer' where tenant_id=${tenantId} and principal_id=${editorId} and scope=${scope}`.execute(
          trx,
        );
      else
        await trx
          .deleteFrom("auth_session")
          .where("tenant_id", "=", tenantId)
          .where("object_id", "=", editorId)
          .execute();
      return { response };
    });
    expect(await response).toBe(403);
  }
  editor = await session(editorId, false);
  expect(await report(editor)).toEqual(pending);
  await sql`alter table audit_entry add constraint reject_decision check(action <> 'resolveConflict')`.execute(
    db,
  );
  expect((await resolve(editor, pending, conflict.id, "ours")).statusCode).toBe(
    500,
  );
  expect(await report(editor)).toEqual(pending);
  expect(await audit()).toHaveLength(1);
  await sql`alter table audit_entry drop constraint reject_decision`.execute(
    db,
  );
  expect((await resolve(editor, pending, conflict.id, "ours")).statusCode).toBe(
    204,
  );
  expect((await resolve(editor, pending, conflict.id, "ours")).statusCode).toBe(
    409,
  );
  const decisions = await audit();
  expect(decisions).toMatchObject([
    {},
    { actorId: editorId, action: "resolveConflict", subject: "rule shared" },
  ]);
  expect(decisions[1]?.reason).toContain("ours");
  expect(decisions[1]?.scopes).toContain(scope);
  expect(await commit(editor)).toBe(3);
  expect(await ruleOperations(db, pending.setId)).toMatchObject([
    { author_id: editorId, rule_id: shared.id },
  ]);
  const [decision] = (
    await sql`select resolver_id,resolver_tenant,resolution from rebase_conflict where id=${conflict.id}`.execute(
      db,
    )
  ).rows;
  expect(decision).toEqual({
    resolver_id: editorId,
    resolver_tenant: tenantId,
    resolution: { choice: "ours" },
  });
  const undo = await app.inject({
    method: "POST",
    url: "/api/versions/3/revert",
    cookies: editor,
    headers: { origin },
    payload: { head: 3, zoneIds: [] },
  });
  expect(undo.statusCode, undo.body).toBe(201);
  expect((await workspace(editor)).rules).toEqual([
    { ...shared, name: "published" },
  ]);
}, 30000);

it("reopens a reviewed Change set and clears all Approvals when a Rule conflict is resolved", async () => {
  const owner = await session(randomUUID()),
    other = await session(randomUUID());
  await policy(other);
  const shared = baseRule("review-conflict");
  await rule(other, shared, "create");
  await commit(other);
  const levels = async (level: string) =>
    app.inject({
      method: "PUT",
      url: "/api/instance/approval",
      cookies: owner,
      headers: { origin },
      payload: { level },
    });
  await levels("four-eyes");
  await rule(owner, { ...shared, comment: "private" }, "edit");
  const pending = await ready(owner),
    path = "/api/change-sets/" + pending.setId;
  const { token } = (
    await app.inject({ url: "/api/change-sets", cookies: owner })
  ).json<{ token: string }>();
  expect(
    (
      await app.inject({
        method: "PUT",
        url: path + "/details",
        cookies: owner,
        headers: { origin },
        payload: { token, description: "Reviewed change", ticket: "" },
      })
    ).statusCode,
  ).toBe(204);
  for (const [cookies, decision] of [
    [owner, "submit"],
    [other, "approve"],
  ] as const)
    expect(
      (
        await app.inject({
          method: "POST",
          url: path + "/decision",
          cookies,
          headers: { origin },
          payload: {
            revision: pending.revision,
            decision,
            ...(decision === "approve" && {
              approvalKey: await approvalKey(cookies, path, pending.revision),
            }),
          },
        })
      ).statusCode,
    ).toBe(204);
  await levels("none");
  await rule(other, { ...shared, comment: "published" }, "edit");
  await commit(other);
  const conflict = await report(owner);
  expect(
    (await resolve(owner, conflict, firstConflict(conflict).id, "ours"))
      .statusCode,
  ).toBe(204);
  const inbox = await app.inject({
    url: "/api/change-sets/reviews",
    cookies: owner,
  });
  expect(inbox.json()).toEqual([]);
  expect(
    (
      await sql`select from change_set_approval where set_id=${pending.setId} and invalidated_at is null`.execute(
        db,
      )
    ).rows,
  ).toHaveLength(0);
}, 30000);

const bindingAsgId = zone.managedNsgId.replace(
  /networksecuritygroups\/[^/]+$/i,
  "applicationsecuritygroups/verified-binding",
);
const bindingObject = (id: string, asgId = bindingAsgId) => ({
  kind: "externalAsg",
  id,
  name: id,
  asgId,
});
async function observeBinding(owner?: string | null, address = "10.0.0.7") {
  const { revision } = await db
    .selectFrom("environment")
    .select("revision")
    .where("id", "=", envId)
    .executeTakeFirstOrThrow();
  await saveNetworkRead(db, envId, revision, {
    vnets: [],
    subnets: [
      {
        id: zone.subnetId,
        vnetId: zone.vnetId,
        name: zone.name,
        region: "eastus",
        nsgId: null,
        prefixes: zone.prefixes,
        privateEndpointNetworkPolicies: "Enabled",
        privateEndpointIps: [],
        reasons: [],
      },
    ],
    networkInterfaces: [],
    privateEndpoints: [],
    privateEndpointSubnetIds: [],
    externalAsgs:
      owner === null
        ? []
        : [
            {
              id: bindingAsgId,
              ...(owner && { owner }),
              ipv6OnlyMemberIds: [],
              members: [
                {
                  id: bindingAsgId.replace(
                    "applicationsecuritygroups",
                    "networkinterfaces",
                  ),
                  addresses: [{ subnetId: zone.subnetId, address }],
                },
              ],
            },
          ],
  });
}
async function bindingEditor(admin: Cookies) {
  const principalId = randomUUID();
  const response = await app.inject({
    method: "PUT",
    url: "/api/access/assignments",
    cookies: admin,
    headers: { origin },
    payload: {
      scope: "zone:" + zone.id,
      role: "editor",
      principalId,
      kind: "user",
    },
  });
  expect(response.statusCode).toBe(204);
  return session(principalId, false);
}
async function putBinding(
  cookies: Cookies,
  object: ReturnType<typeof bindingObject>,
  verb = "create",
) {
  return app.inject({
    method: "PUT",
    url: "/api/objects/addresses/" + object.id,
    cookies,
    headers: { origin },
    payload: { object, verb, token: (await workspace(cookies)).token },
  });
}

it("drafts a verified External ASG as a Zone editor and gates publication by Affected Zones", async () => {
  const admin = await session(randomUUID());
  await policy(admin);
  const editor = await bindingEditor(admin);
  const object = bindingObject("zone-editor-binding");
  expect((await putBinding(editor, object)).statusCode).toBe(422);
  await observeBinding(randomUUID()); // A tag from another Instance is allowed.
  const created = await putBinding(editor, object);
  expect(created.statusCode, created.body).toBe(200);
  const unused = await ready(editor);
  const denied = await post(app, editor, unused);
  expect(denied.statusCode, denied.body).toBe(403);

  await rule(
    editor,
    {
      ...baseRule("asg-zone-access"),
      source: [object.id],
      destination: [zone.id],
    },
    "create",
  );
  expect(await commit(editor)).toBe(1);
  const published = await workspace(admin);
  expect(published.objects).toContainEqual(expect.objectContaining(object));
}, 30000);

it("rechecks a catalogued External ASG at publication and keeps accepted membership Version-pinned", async () => {
  const admin = await session(randomUUID());
  await policy(admin);
  await observeBinding();
  const first = await putBinding(admin, bindingObject("existing-binding"));
  expect(first.statusCode, first.body).toBe(200);
  expect(await commit(admin)).toBe(1);
  const inventoryFor = async (version: number) =>
    (
      await db
        .selectFrom("version_translation")
        .select("inventory")
        .where("version", "=", version)
        .executeTakeFirstOrThrow()
    ).inventory.externalAsgs;
  const pinned = await inventoryFor(1);
  expect(pinned).toMatchObject([{ id: bindingAsgId }]);

  const alias = await putBinding(
    admin,
    bindingObject("new-binding-to-catalogued-asg"),
  );
  expect(alias.statusCode, alias.body).toBe(200);
  const request = await ready(admin);
  await observeBinding(null);
  const missing = await post(app, admin, request);
  expect(missing.statusCode, missing.body).toBe(409);
  expect(missing.json()).toMatchObject({ reason: "candidateUnavailable" });
  const instance = await db
    .selectFrom("nsgfw_instance")
    .select("id")
    .executeTakeFirstOrThrow();
  await observeBinding(instance.id);
  const taken = await post(app, admin, request);
  expect(taken.statusCode, taken.body).toBe(409);
  expect(taken.json()).toMatchObject({ reason: "candidateUnavailable" });

  await observeBinding(undefined, "10.0.0.8");
  expect(await commit(admin)).toBe(2);
  expect(await inventoryFor(1)).toEqual(pinned);
}, 30000);

it("validates and pins the selected External ASG when editing an object conflict", async () => {
  const admin = await session(randomUUID());
  await policy(admin);
  const editor = await bindingEditor(admin);
  const id = "conflict-binding";
  const original = {
    kind: "ip",
    id,
    name: "Original binding",
    address: "192.0.2.10",
  };
  const put = (cookies: Cookies, object: typeof original, verb: string) =>
    edit(cookies, "/api/objects/addresses/" + id, { object, verb });
  await put(admin, original, "create");
  await commit(admin);
  await put(editor, { ...original, address: "192.0.2.11" }, "edit");
  await put(admin, { ...original, address: "192.0.2.12" }, "edit");
  await commit(admin);

  const pending = await report(editor);
  const conflict = firstConflict(pending);
  expect(conflict).toMatchObject({ kind: "object", entity_id: id });
  const value = bindingObject(id);
  expect(
    (await resolve(editor, pending, conflict.id, "edit", value)).statusCode,
  ).toBe(422);
  expect(await report(editor)).toEqual(pending);
  await observeBinding();
  const resolved = await resolve(editor, pending, conflict.id, "edit", value);
  expect(resolved.statusCode, resolved.body).toBe(204);
  expect(await objectOperations(db, pending.setId)).toMatchObject([
    { value, asg_pin: { id: bindingAsgId } },
  ]);
}, 30000);

it("reuses the verified pinned External ASG Address through the Zone Import REST flow", async () => {
  const admin = await session(randomUUID());
  await policy(admin);
  await prepareOnboarding();
  const observed = importFixture();
  observed.externalAsgs = [
    {
      id: bindingAsgId,
      members: [
        {
          id: bindingAsgId.replace(
            "applicationsecuritygroups",
            "networkinterfaces",
          ),
          addresses: [
            { subnetId: vnetId + "/subnets/green", address: "10.26.3.7" },
          ],
        },
      ],
      ipv6OnlyMemberIds: [],
    },
  ];
  await saveNetworkRead(db, envId, 1, observed);
  const object = bindingObject("existing-import-binding");
  const created = await putBinding(admin, object);
  expect(created.statusCode, created.body).toBe(200);
  const version = await commit(admin);
  const pinned = await db
    .selectFrom("version_translation")
    .select("inventory")
    .where("version", "=", version)
    .executeTakeFirstOrThrow();
  expect(pinned.inventory.externalAsgs).toMatchObject(observed.externalAsgs);

  const group = observed.externalAsgs[0];
  const legacy = observed.nsgs?.[0];
  const allow = legacy?.rules[0];
  const deny = legacy?.rules.find((row) => row.name === "Other-Web-Ports");
  if (!group || !legacy || !allow || !deny)
    throw new Error("Missing Import fixture");
  // Make ASG membership decisive for HTTPS before the default AllowVnetInBound.
  deny.properties.sourceAddressPrefix = "10.26.3.8/32";
  // The latest poll sees another member before an Inventory Adopt publishes it.
  group.members.push({
    id: vnetId.replace(/virtualnetworks\/[^/]+$/i, "networkInterfaces/nic-2"),
    addresses: [{ subnetId: vnetId + "/subnets/green", address: "10.26.3.8" }],
  });
  legacy.asgMembers = { [bindingAsgId]: ["10.26.3.7", "10.26.3.8"] };
  allow.properties.sourceApplicationSecurityGroups = [
    { id: bindingAsgId.toUpperCase() },
  ];
  await saveNetworkRead(db, envId, 1, observed);
  const target = { environmentId: envId, subnetId: vnetId + "/subnets/adopt" };
  const proposal = await app.inject({
    url: "/api/zones/onboarding?" + new URLSearchParams(target).toString(),
    cookies: admin,
  });
  expect(proposal.statusCode, proposal.body).toBe(200);
  const { proposalKey } = proposal.json<ZoneProposal>();
  const imported = await edit(
    admin,
    "/api/zones/onboarding",
    {
      ...target,
      proposalKey,
      name: "External ASG Import",
      egressPosture: "strict",
      includeDns: false,
    },
    "POST",
  );
  expect(imported.rules).toContainEqual(
    expect.objectContaining({
      name: "Allow-Web",
      source: [object.id],
    }),
  );
  expect(
    imported.objects.filter((address) => address.kind === "externalAsg"),
  ).toEqual([expect.objectContaining(object)]);
  const { setId, revision } = await ready(admin);
  const stored = await app.inject({
    url: "/api/change-sets/" + setId + "/previews/" + String(revision),
    cookies: admin,
  });
  expect(stored.statusCode, stored.body).toBe(200);
  const { artifact } = stored.json<{ artifact: DraftPreview }>();
  if (artifact.status !== "ready")
    throw new Error("Expected a ready Import Preview");
  expect(artifact.imports?.[0]?.changes).toEqual([]);
  const usesReference = expandPreviewNsgs(artifact.preview).some((change) =>
    change.rules.some(
      (entry) =>
        "after" in entry &&
        "sourcePartition" in entry.after.rule &&
        entry.after.rule.sourcePartition[0] === "asg" &&
        entry.after.rule.source.includes(bindingAsgId),
    ),
  );
  expect(usesReference).toBe(true);
}, 30000);

it("keeps mixed Onboarding and ASG pin history intact when publication rejects the binding", async () => {
  const admin = await session(randomUUID());
  await policy(admin);
  await prepareOnboarding();
  const network = onboardingFixture();
  const asg = { id: bindingAsgId, members: [], ipv6OnlyMemberIds: [] };
  network.externalAsgs = [asg];
  const observe = () => saveNetworkRead(db, envId, 1, network);
  await observe();
  await onboard(admin, "Mixed ASG onboarding");
  const response = await putBinding(
    admin,
    bindingObject("mixed-onboarding-binding"),
  );
  expect(response.statusCode, response.body).toBe(200);
  const first = await ready(admin);
  const pins = () =>
    db
      .selectFrom("zone_pin_revision")
      .selectAll()
      .where("set_id", "=", first.setId)
      .execute();
  const original = await pins();
  const subnet = network.subnets.find((s) => s.id === subnetId);
  if (!subnet) throw new Error("Missing target subnet");
  subnet.prefixes = ["10.26.22.0/24"];
  network.externalAsgs = [];
  await observe();
  const rejected = await post(app, admin, first);
  expect(rejected.statusCode, rejected.body).toBe(409);
  expect(rejected.json()).toEqual({ reason: "candidateUnavailable" });
  expect(await pins()).toEqual(original);
  expect(await ready(admin)).toEqual(first);

  network.externalAsgs = [asg];
  await observe();
  const refresh = await post(app, admin, first);
  expect(refresh.statusCode, refresh.body).toBe(409);
  expect(refresh.json()).toEqual({ reason: "previewChanged" });
  const second = await ready(admin);
  expect(second.revision).toBeGreaterThan(first.revision);
  expect(await pins()).toMatchObject([
    ...original,
    { revision: first.revision + 1 },
  ]);
  expect(await commit(admin)).toBe(1);
}, 30000);
