import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  migrate,
  openDatabase,
  replaceSession,
  refreshServiceTagCatalog,
} from "@nsgfw/db";
import { beforeAll, afterAll, it, expect } from "vitest";
import { buildAppServer } from "../src/http.js";
import type { RuleWorkspace } from "../../web/src/rule-api.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL required for Rule API tests");
const schema = "rules_" + randomUUID().replaceAll("-", "");
const scoped = new URL(url);
scoped.searchParams.set(
  "options",
  [scoped.searchParams.get("options"), "-c search_path=" + schema]
    .filter(Boolean)
    .join(" "),
);
const owner = openDatabase(url, "migrate"),
  db = openDatabase(scoped.href);
const origin = "https://console.example.test",
  tenantId = "tenant";
let app: Awaited<ReturnType<typeof buildAppServer>>;
beforeAll(async () => {
  await owner.schema.createSchema(schema).execute();
  await migrate(db);
  app = await buildAppServer(undefined, {
    db,
    origin,
    tenantId,
    accessContact: "",
    identityProvider: {
      authorizationUrl() {
        throw new Error("Unused");
      },
      redeem() {
        throw new Error("Unused");
      },
    },
  });
});
afterAll(async () => {
  await app.close();
  await db.destroy();
  await owner.schema.dropSchema(schema).ifExists().cascade().execute();
  await owner.destroy();
});
async function session(object_id: string, instance_admin = true) {
  const token = randomBytes(32).toString("base64url");
  await replaceSession(db, undefined, {
    session_hash: createHash("sha256").update(token).digest("base64url"),
    tenant_id: tenantId,
    object_id,
    display_name: object_id,
    instance_admin,
  });
  return { "__Host-nsgfw-session": token };
}
type Cookies = Record<string, string>;
const get = (cookies: Cookies) =>
  app.inject({ url: "/api/rule-base", cookies });
const put = (
  cookies: Cookies,
  token: string,
  rule: typeof sample,
  verb = "create",
  id = rule.id,
  requestOrigin = origin,
) =>
  app.inject({
    method: "PUT",
    url: "/api/rules/" + id,
    payload: { token, verb, rule },
    headers: { origin: requestOrigin },
    cookies,
  });
const discard = (cookies: Cookies, token: string) =>
  app.inject({
    method: "DELETE",
    url: "/api/change-sets/current",
    payload: { token },
    headers: { origin },
    cookies,
  });
const sample = {
  id: "r1",
  name: "Allow DNS",
  source: ["builtin:any-address"],
  destination: ["builtin:any-address"],
  service: ["builtin:any-service"],
  enabled: true,
  action: "allow",
  comment: "",
  ticketReference: "INC-8",
  owner: { kind: "group", id: "ops" },
};

it("guards each Rule workspace with the session role and write origin", async () => {
  const denied = await session("guest", false),
    allowed = await session("editor");
  for (const [cookies, status] of [
    [{}, 401],
    [denied, 403],
  ] as const) {
    expect((await get(cookies)).statusCode).toBe(status);
    expect((await put(cookies, "token", sample)).statusCode).toBe(status);
    expect((await discard(cookies, "token")).statusCode).toBe(status);
  }
  expect(
    (
      await put(
        allowed,
        "token",
        sample,
        "create",
        "r1",
        "https://other.example.test",
      )
    ).statusCode,
  ).toBe(403);
});

it("validates before opening, serializes racing writes and prevents retries from reviving discarded work", async () => {
  const alice = await session("alice"),
    otherTab = await session("alice"),
    bob = await session("bob");
  const initial = (await get(alice)).json<RuleWorkspace>();
  expect(initial).toMatchObject({
    changeSet: null,
    rules: [],
    addresses: [{ id: "builtin:any-address" }],
    services: [{ id: "builtin:any-service" }],
  });
  const invalid = await put(alice, initial.token, {
    ...sample,
    name: "",
    source: [],
    destination: ["builtin:any-service"],
    service: ["missing"],
    owner: { kind: "group", id: "" },
  });
  expect(invalid.statusCode).toBe(422);
  expect(invalid.json<{ errors: unknown[] }>().errors).toEqual(
    expect.arrayContaining([
      { code: "invalidField", params: { path: ["name"] } },
      { code: "emptySelection", params: { path: ["source"] } },
      { code: "invalidField", params: { path: ["owner", "id"] } },
    ]),
  );
  const badRef = await put(alice, initial.token, {
    ...sample,
    service: ["missing"],
  });
  expect(badRef.json<unknown>()).toMatchObject({
    errors: [{ code: "unknownReference", params: { path: ["service", 0] } }],
  });
  expect((await get(alice)).json<RuleWorkspace>()).toEqual(initial);

  const results = await Promise.all(
    [alice, otherTab].map((actor) => put(actor, initial.token, sample)),
  );
  expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  const created = (await get(otherTab)).json<RuleWorkspace>();
  expect(created).toMatchObject({
    rules: [sample],
    changeSet: { revision: 1, baseVersion: 0 },
  });
  const updated = {
    ...sample,
    name: "DNS policy",
    enabled: false,
    comment: "review",
  };
  const write = await put(otherTab, created.token, updated, "edit");
  expect(write.statusCode).toBe(200);
  const edited = write.json<RuleWorkspace>();
  expect(edited).toMatchObject({
    rules: [updated],
    changeSet: {
      id: created.changeSet?.id,
      revision: 2,
      changedRuleIds: [sample.id],
    },
  });
  expect((await put(alice, created.token, sample, "edit")).statusCode).toBe(
    409,
  );
  expect(
    (
      await put(
        alice,
        edited.token,
        { ...updated, id: "changed-id" },
        "edit",
        updated.id,
      )
    ).statusCode,
  ).toBe(422);
  expect((await get(bob)).json<RuleWorkspace>()).toMatchObject({
    rules: [],
    changeSet: null,
  });
  expect((await discard(bob, edited.token)).statusCode).toBe(409);
  const ops = await db
    .selectFrom("rule_operation")
    .select(["revision", "verb", "author_id", "rule_id"])
    .orderBy("revision")
    .execute();
  expect(ops).toEqual(
    ["create", "edit"].map((verb, i) => ({
      revision: i + 1,
      verb,
      author_id: "alice",
      rule_id: "r1",
    })),
  );
  const bobDraft = await put(
    bob,
    (await get(bob)).json<RuleWorkspace>().token,
    { ...sample, name: "Bob's Rule" },
  );
  expect(bobDraft.statusCode).toBe(200);
  expect((await discard(alice, created.token)).statusCode).toBe(409);
  expect((await discard(alice, edited.token)).statusCode).toBe(204);
  expect((await put(otherTab, initial.token, sample)).statusCode).toBe(409);
  expect((await get(alice)).json<RuleWorkspace>()).toMatchObject({
    rules: [],
    changeSet: null,
  });
  expect((await get(bob)).json<RuleWorkspace>().rules[0]?.name).toBe(
    "Bob's Rule",
  );
  expect(
    (await discard(bob, bobDraft.json<RuleWorkspace>().token)).statusCode,
  ).toBe(204);
});

it("replays against the pinned Version, resolves stored selections and preserves committed values on discard", async () => {
  await db.insertInto("rule_base_version").values({ number: 1 }).execute();
  await db
    .insertInto("rule_base_value")
    .values(
      [
        {
          kind: "address",
          id: "dns",
          value: JSON.stringify({
            id: "dns",
            kind: "ip",
            name: "Resolver",
            address: "10.0.0.2",
          }),
        },
        {
          kind: "rule",
          id: "r1",
          value: JSON.stringify({ ...sample, destination: ["dns"] }),
        },
        { kind: "placement", id: "r1", value: JSON.stringify({ position: 1 }) },
      ].map((row) => ({
        ...row,
        kind: row.kind as "address" | "rule" | "placement",
        first_version: 1,
        end_version: null,
      })),
    )
    .execute();
  const alice = await session("alice"),
    bob = await session("bob");
  const before = (await get(alice)).json<RuleWorkspace>();
  expect(before.addresses).toContainEqual({ id: "dns", name: "Resolver" });
  const candidate = await put(
    alice,
    before.token,
    { ...sample, comment: "private" },
    "edit",
  );
  expect(candidate.json<RuleWorkspace>().changeSet?.baseVersion).toBe(1);
  await db.transaction().execute(async (trx) => {
    await trx.insertInto("rule_base_version").values({ number: 2 }).execute();
    await trx
      .updateTable("rule_base_value")
      .set({ end_version: 2 })
      .where("kind", "=", "rule")
      .execute();
    await trx
      .insertInto("rule_base_value")
      .values({
        kind: "rule",
        id: sample.id,
        first_version: 2,
        end_version: null,
        value: JSON.stringify({ ...sample, name: "Published" }),
      })
      .execute();
  });
  expect((await get(bob)).json<RuleWorkspace>().rules[0]?.name).toBe(
    "Published",
  );
  const pinned = (await get(alice)).json<RuleWorkspace>();
  expect(pinned.rules[0]).toMatchObject({
    name: sample.name,
    comment: "private",
  });
  expect((await discard(alice, pinned.token)).statusCode).toBe(204);
  expect((await get(alice)).json<RuleWorkspace>().rules).toEqual(
    (await get(bob)).json<RuleWorkspace>().rules,
  );
});

it("replays interleaved private Rule and Object operations and names every direct use", async () => {
  const editor = await session("object-editor"),
    other = await session("object-reader");
  let view = (await get(editor)).json<RuleWorkspace>();
  async function object(
    collection: string,
    verb: "create" | "edit" | "delete",
    value: { id: string; name: string; kind: string; [key: string]: unknown },
    expected = 200,
  ) {
    const response = await app.inject({
      method: verb === "delete" ? "DELETE" : "PUT",
      url: "/api/objects/" + collection + "/" + value.id,
      cookies: editor,
      headers: { origin },
      payload:
        verb === "delete"
          ? { token: view.token }
          : { token: view.token, verb, object: value },
    });
    expect(response.statusCode, response.body).toBe(expected);
    if (expected === 200) view = response.json<RuleWorkspace>();
    return response;
  }
  const address = {
    id: "srv",
    kind: "ip",
    name: "Server",
    address: "10.0.0.5",
  };
  const group = {
    id: "apps",
    kind: "addressGroup",
    name: "Applications",
    members: [address.id],
  };
  const service = {
    id: "web",
    kind: "service",
    name: "HTTPS",
    protocol: "tcp",
    ports: { from: 443, to: 443 },
  };
  const services = {
    id: "svc-set",
    kind: "serviceGroup",
    name: "Web services",
    members: [service.id],
  };
  await object("addresses", "create", address);
  const stale = view.token;
  await object("addresses", "create", group);
  await object("addresses", "edit", { ...group, members: [group.id] }, 422);
  await object("services", "create", service);
  await object("serviceGroups", "create", services);
  const rule = {
    ...sample,
    id: "references",
    source: [address.id],
    service: [services.id],
  };
  expect((await put(editor, stale, rule)).statusCode).toBe(409);
  const created = await put(editor, view.token, rule);
  expect(created.statusCode).toBe(200);
  view = created.json<RuleWorkspace>();
  expect(
    (await object("addresses", "delete", address, 422)).json<unknown>(),
  ).toEqual({
    usedBy: [
      { kind: "rule", id: rule.id, name: rule.name },
      { kind: group.kind, id: group.id, name: group.name },
    ],
  });
  expect(
    (await object("services", "delete", service, 422)).json<unknown>(),
  ).toMatchObject({ usedBy: [{ name: services.name }] });
  await object("addresses", "edit", { ...address, name: "Web server" });
  await object("services", "edit", {
    ...service,
    ports: { from: 440, to: 443 },
  });
  await object("serviceGroups", "edit", { ...services, name: "Web" });
  await object("addresses", "edit", { ...group, members: [] });
  async function action(verb: "clone" | "delete", id: string) {
    const response = await app.inject({
      method: "POST",
      url: "/api/rules/actions",
      cookies: editor,
      headers: { origin },
      payload: { token: view.token, verb, ids: [id] },
    });
    expect(response.statusCode, response.body).toBe(200);
    view = response.json<RuleWorkspace>();
  }
  await action("clone", rule.id);
  const clone = view.rules.find(
    (r) => r.id !== rule.id && r.source.includes(address.id),
  );
  if (!clone) throw new Error("Missing private clone");
  const detach = await put(
    editor,
    view.token,
    { ...rule, source: sample.source, service: sample.service },
    "edit",
  );
  expect(detach.statusCode).toBe(200);
  view = detach.json<RuleWorkspace>();
  expect(
    (await object("serviceGroups", "delete", services, 422)).json<unknown>(),
  ).toEqual({ usedBy: [{ kind: "rule", id: clone.id, name: clone.name }] });
  await action("delete", clone.id);
  await object("serviceGroups", "delete", services);
  await object("services", "delete", service);
  await object("addresses", "delete", group);
  await object("addresses", "delete", address);
  expect(view.changeSet).toMatchObject({
    revision: 16,
    changedObjectIds: [address.id, group.id, service.id, services.id],
  });
  expect((await get(editor)).json<RuleWorkspace>()).toEqual(view);
  expect((await get(other)).json<RuleWorkspace>().changeSet).toBeNull();
  expect((await discard(editor, view.token)).statusCode).toBe(204);
});

it("keeps the last good snapshot and refreshes every due VNet region once across subscriptions", async () => {
  const subscriptions = ["a", "b", "a"];
  const calls: string[] = [];
  let broken = false;
  const azure = {
    regions: (sub: string) =>
      Promise.resolve(
        sub === "a" ? ["westus", "eastus"] : ["eastus", "northcentralus"],
      ),
    tags(sub: string, region: string) {
      calls.push(sub + "/" + region);
      if (broken && region === "westus")
        return Promise.reject(new Error("Unavailable"));
      return Promise.resolve([
        { name: "Storage." + region, prefixes: ["10.0.0.0/8"] },
      ]);
    },
  };
  const initial = new Date("2026-03-01T12:00:00Z"),
    tomorrow = new Date("2026-03-02T00:05:00Z");
  await refreshServiceTagCatalog(db, subscriptions, azure, initial);
  await refreshServiceTagCatalog(db, subscriptions, azure, initial);
  expect(calls).toEqual(["a/westus", "a/eastus", "b/northcentralus"]);
  const reader = await session("tag-reader");
  expect((await get(reader)).json<RuleWorkspace>().serviceTags).toEqual([
    "Storage.eastus",
    "Storage.northcentralus",
    "Storage.westus",
  ]);
  let token = (await get(reader)).json<RuleWorkspace>().token;
  async function addressTag(
    tag: string,
    verb: "create" | "edit",
    name: string,
  ) {
    const result = await app.inject({
      method: "PUT",
      url: "/api/objects/addresses/archive",
      cookies: reader,
      headers: { origin },
      payload: {
        token,
        verb,
        object: { kind: "serviceTag", id: "archive", name, tag },
      },
    });
    if (result.statusCode === 200) token = result.json<RuleWorkspace>().token;
    return result.statusCode;
  }
  expect(await addressTag("Storage.unknown", "create", "Archive")).toBe(422);
  expect(await addressTag("Storage.westus", "create", "Archive")).toBe(200);
  broken = true;
  await expect(
    refreshServiceTagCatalog(db, subscriptions, azure, tomorrow),
  ).rejects.toThrow();
  const catalog = await db
    .selectFrom("service_tag_catalog")
    .selectAll()
    .orderBy("region")
    .execute();
  expect(catalog.map((c) => c.refreshed_at)).toEqual([
    tomorrow,
    tomorrow,
    initial,
  ]);
  expect(catalog[2]?.tags).toEqual([
    { name: "Storage.westus", prefixes: ["10.0.0.0/8"] },
  ]);
  broken = false;
  await refreshServiceTagCatalog(db, subscriptions, azure, tomorrow);
  expect(calls.slice(6)).toEqual(["a/westus"]);
  await refreshServiceTagCatalog(db, ["b"], azure, tomorrow);
  expect((await get(reader)).json<RuleWorkspace>().serviceTags).toEqual([
    "Storage.eastus",
    "Storage.northcentralus",
  ]);
  // Existing references remain editable even when the observed tag disappears.
  expect(await addressTag("Storage.westus", "edit", "Legacy archive")).toBe(
    200,
  );
});

it("replays atomic table actions in the author's candidate with global placement neighbours", async () => {
  const alice = await session("table-editor"),
    other = await session("table-reader");
  let state = (await get(alice)).json<RuleWorkspace>();
  const initial = state.rules;
  for (const id of ["A", "B", "C", "D", "E"]) {
    const res = await put(alice, state.token, {
      ...sample,
      id,
      name: id,
      enabled: id !== "D",
      ...(id === "D" && { expiryDate: "2000-01-01" }),
    });
    expect(res.statusCode).toBe(200);
    state = res.json<RuleWorkspace>();
  }
  const action = (
    verb: string,
    ids: string[],
    extra: Record<string, unknown> = {},
    cookies: Record<string, string> = alice,
    requestOrigin = origin,
  ) =>
    app.inject({
      method: "POST",
      url: "/api/rules/actions",
      headers: { origin: requestOrigin },
      cookies,
      payload: { verb, ids, token: state.token, ...extra },
    });
  const apply = async (
    verb: string,
    ids: string[],
    extra: Record<string, unknown> = {},
  ) => {
    const res = await action(verb, ids, extra);
    expect(res.statusCode, res.body).toBe(200);
    state = res.json<RuleWorkspace>();
    expect((await get(alice)).json<RuleWorkspace>()).toEqual(state);
  };
  const ids = () => state.rules.slice(initial.length).map((r) => r.id);
  const start = state;
  expect(
    (await action("move", ["C", "E"], { target: "A", side: "before" }, {}))
      .statusCode,
  ).toBe(401);
  expect(
    (await action("disable", ["A"], {}, await session("table-guest", false)))
      .statusCode,
  ).toBe(403);
  expect(
    (await action("delete", ["A"], {}, alice, "https://other.example.test"))
      .statusCode,
  ).toBe(403);
  expect((await action("delete", ["A"], {}, other)).statusCode).toBe(409);
  expect(
    (await action("move", ["C", "E"], { target: "C", side: "before" }))
      .statusCode,
  ).toBe(409);
  expect((await action("disable", ["A", "missing"])).statusCode).toBe(404);
  expect((await action("disable", ["A", "A"])).statusCode).toBe(400);
  expect((await action("move", ["A"])).statusCode).toBe(400);
  expect((await get(alice)).json<RuleWorkspace>()).toEqual(start);
  await apply("move", ["E", "C"], { target: "B", side: "before" });
  expect(ids()).toEqual(["A", "C", "E", "B", "D"]);
  if (!state.changeSet) throw new Error("Missing Change set");
  expect(
    await db
      .selectFrom("rule_operation")
      .select(["rule_id", "previous_id", "next_id", "author_id"])
      .where("set_id", "=", state.changeSet.id)
      .where("verb", "=", "move")
      .orderBy("revision")
      .execute(),
  ).toEqual([
    { rule_id: "C", previous_id: "A", next_id: "E", author_id: "table-editor" },
    { rule_id: "E", previous_id: "C", next_id: "B", author_id: "table-editor" },
  ]);
  const moved = state;
  await apply("move", ["E", "C"], { target: "B", side: "before" });
  expect(state).toEqual(moved);
  await apply("disable", ["A", "C"]);
  expect((await action("enable", ["A", "D"])).json<unknown>()).toMatchObject({
    errors: [{ code: "pastExpiry", params: { path: ["expiryDate"] } }],
  });
  expect((await get(alice)).json<RuleWorkspace>()).toEqual(state);
  await apply("enable", ["A", "C"]);
  await apply("clone", ["C"]);
  const cloned = state.rules.find((r) => r.id !== "C" && r.name === "C");
  if (!cloned) throw new Error("Missing clone");
  expect(cloned).toEqual({
    ...state.rules.find((r) => r.id === "C"),
    id: cloned.id,
  });
  expect(ids()).toEqual(["A", "C", cloned.id, "E", "B", "D"]);
  await apply("delete", ["C", cloned.id]);
  expect(ids()).toEqual(["A", "E", "B", "D"]);
  expect(
    (await action("delete", ["A"], { token: start.token })).statusCode,
  ).toBe(409);
  expect((await get(other)).json<RuleWorkspace>().rules).toEqual(initial);
  expect((await discard(alice, state.token)).statusCode).toBe(204);
  expect((await get(alice)).json<RuleWorkspace>().rules).toEqual(initial);
});
