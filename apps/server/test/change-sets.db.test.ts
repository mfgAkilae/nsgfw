import { lockSelection } from "../../../packages/db/src/change-sets.js";
import { seedCoverage } from "../../../e2e/coverage-fixture.js";
import { graphDirectory } from "../src/directory.js";
import { randomUUID } from "node:crypto";
import { beforeEach, expect, it } from "vitest";
import { sql } from "kysely";
import type { RuleWorkspace } from "../../web/src/rule-api.js";
import {
  app,
  replica,
  db,
  origin,
  tenantId,
  zone,
  session,
  edit,
  post,
  readyPreview,
  restartServer,
  options,
  addSecondZone,
  type Cookies,
} from "./publication-fixture.js";

beforeEach(async () => {
  await sql`update instance_commit_policy set sharing_enabled=true`.execute(db);
});
async function list(cookies: Cookies) {
  const r = await replica.inject({ url: "/api/change-sets", cookies });
  expect(r.statusCode).toBe(200);
  return r.json<{
    token: string;
    sets: {
      id: string;
      current: boolean;
      ownerId: string;
      coeditors: string[];
      editCount: number;
      baseVersion: number;
      authors: { id: string; edits: number }[];
    }[];
  }>();
}
async function workspace(cookies: Cookies) {
  return (
    await replica.inject({ url: "/api/rule-base", cookies })
  ).json<RuleWorkspace>();
}
function mutate(
  cookies: Cookies,
  path: string,
  method: "PUT" | "POST" | "DELETE",
  token: string,
  extra: Record<string, unknown> = {},
) {
  return app.inject({
    url: "/api/change-sets" + path,
    method,
    cookies,
    headers: { origin },
    payload: { token, ...extra },
  });
}
function object(cookies: Cookies, token: string, id: string) {
  return replica.inject({
    url: "/api/objects/addresses/" + id,
    method: "PUT",
    cookies,
    headers: { origin },
    payload: {
      token,
      verb: "create",
      object: { id, name: id, kind: "cidr", prefix: "192.0.2.0/24" },
    },
  });
}
async function manage(
  cookies: Cookies,
  path: string,
  method: "PUT" | "POST" | "DELETE",
) {
  expect(
    (await mutate(cookies, path, method, (await list(cookies)).token))
      .statusCode,
  ).toBe(204);
}
async function allowCommit(owner: Cookies) {
  const response = await app.inject({
    method: "PUT",
    url: "/api/instance/approval",
    cookies: owner,
    headers: { origin },
    payload: { level: "none" },
  });
  expect(response.statusCode).toBe(204);
}
it("keeps selections private, serializes switches and edits, and rebases a non-current draft after a co-editor Commit", async () => {
  const ownerId = randomUUID(),
    editorId = randomUUID(),
    owner = await session(ownerId),
    editor = await session(editorId),
    outsider = await session(randomUUID());
  const initial = await list(owner);
  for (const headers of [{}, { origin: "https://untrusted.example.test" }]) {
    expect(
      (
        await app.inject({
          url: "/api/change-sets",
          method: "POST",
          cookies: owner,
          headers,
          payload: { token: initial.token },
        })
      ).statusCode,
    ).toBe(403);
  }
  expect((await list(owner)).sets).toEqual([]);
  await allowCommit(owner);
  const urgent = await edit(owner, "urgent", "Urgent fix", "create");
  await manage(owner, "", "POST");
  const large = await edit(owner, "pending", "Large pending change", "create");
  expect(large.setId).not.toBe(urgent.setId);
  await manage(owner, "/" + urgent.setId + "/current", "PUT");
  expect((await workspace(owner)).rules.map((r) => r.id)).toEqual(["urgent"]);
  const observerId = randomUUID(),
    observer = await session(observerId);
  await manage(owner, "/" + large.setId + "/current", "PUT");
  await manage(owner, "/" + large.setId + "/co-editors/" + observerId, "PUT");
  await manage(owner, "/" + urgent.setId + "/current", "PUT");
  await manage(owner, "/" + urgent.setId + "/co-editors/" + observerId, "PUT");
  await manage(observer, "/" + urgent.setId + "/current", "PUT");
  const share = "/" + urgent.setId + "/co-editors/" + editorId;
  await manage(owner, share, "PUT");
  expect((await list(outsider)).sets).toEqual([]);
  expect(
    (
      await mutate(
        outsider,
        "/" + urgent.setId + "/current",
        "PUT",
        (await list(outsider)).token,
      )
    ).statusCode,
  ).toBe(404);
  expect((await list(editor)).sets.map((s) => s.id)).toEqual([urgent.setId]);
  await manage(editor, "/" + urgent.setId + "/current", "PUT");
  // A completion can already own the Preview request when the shared editor
  // locks the set. Its FK check must finish before the revision trigger runs.
  await db.transaction().execute(async (trx) => {
    await lockSelection(trx, { tenant: tenantId, id: editorId });
    await sql`select id from change_set where id=${urgent.setId} for key share nowait`.execute(
      db,
    );
  });
  const editorToken = (await list(editor)).token,
    ownerToken = (await list(owner)).token;
  expect((await mutate(editor, share, "DELETE", editorToken)).statusCode).toBe(
    403,
  );
  expect(
    (await mutate(editor, "/current", "DELETE", editorToken)).statusCode,
  ).toBe(403);
  const concurrent = await Promise.all([
    object(editor, editorToken, "from-editor"),
    object(owner, ownerToken, "from-owner"),
  ]);
  expect(concurrent.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  const authored = await edit(editor, "coauthored", "Shared Edit", "create");
  const latestOwner = (await list(owner)).token;
  const switching = await Promise.all([
    mutate(owner, "/" + large.setId + "/current", "PUT", latestOwner),
    object(owner, latestOwner, "switch-race"),
  ]);
  expect([
    [204, 409],
    [409, 200],
  ]).toContainEqual(switching.map((r) => r.statusCode));
  if (switching[0].statusCode === 204)
    await manage(owner, "/" + urgent.setId + "/current", "PUT");
  const current = await workspace(editor);
  if (!current.changeSet) throw new Error("Missing shared Change set");
  await readyPreview(editor);
  const request = {
    ...authored,
    revision: current.changeSet.revision,
    token: current.token,
  };
  const otherDraft = await edit(
    outsider,
    "private",
    "Other private Edit",
    "create",
  );
  // An older publisher only knows owner attribution. Reject its attempt to
  // publish a co-editor's reviewed token before it can issue a wrong receipt.
  await expect(
    db.transaction().execute(async (trx) => {
      await trx.insertInto("rule_base_version").values({ number: 1 }).execute();
      await sql`insert into version_commit(number,set_id,revision,edit_token,actor_name,description,ticket,engine_version)
      values(1,${request.setId},${request.revision},${request.token},'Legacy',${request.description},'','legacy')`.execute(
        trx,
      );
    }),
  ).rejects.toThrow("records its Actor");
  expect((await post(app, editor, request)).statusCode).toBe(201);
  expect((await post(replica, editor, request)).statusCode).toBe(200);
  expect((await post(app, owner, request)).statusCode).toBe(404);
  expect((await workspace(editor)).changeSet).toBeNull();
  expect((await workspace(observer)).changeSet?.id).toBe(large.setId);
  expect((await workspace(owner)).changeSet?.id).toBe(large.setId);
  expect((await workspace(outsider)).changeSet?.id).toBe(otherDraft.setId);
  expect((await list(owner)).sets).toMatchObject([
    { id: large.setId, current: true, baseVersion: 1 },
  ]);
  await manage(owner, "/" + large.setId + "/current", "PUT");
  expect((await workspace(owner)).rules.map((r) => r.id)).toEqual(
    expect.arrayContaining(["urgent", "coauthored", "pending"]),
  );
  const ops = await db
    .selectFrom("rule_operation")
    .select(["rule_id", "author_id"])
    .where("set_id", "=", urgent.setId)
    .execute();
  expect(ops).toEqual(
    expect.arrayContaining([
      { rule_id: "urgent", author_id: ownerId },
      { rule_id: "coauthored", author_id: editorId },
    ]),
  );
  expect(
    (
      await sql<{
        actor_id: string;
      }>`select actor_id from version_commit where set_id=${urgent.setId}`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ actor_id: editorId }]);
  const audit = await db
    .selectFrom("audit_entry")
    .select(["action", "actorId"])
    .where("setId", "=", urgent.setId)
    .execute();
  expect(audit).toEqual(
    expect.arrayContaining([
      { action: "addCoeditor", actorId: ownerId },
      { action: "createRule", actorId: editorId },
      { action: "commit", actorId: editorId },
    ]),
  );
}, 30000);

it("checks the co-editor's own current Scope and drops access and stale tokens on removal", async () => {
  const ownerId = randomUUID(),
    editorId = randomUUID(),
    owner = await session(ownerId),
    editor = await session(editorId.toUpperCase(), false);
  const grant = (role: string) =>
    app.inject({
      url: "/api/access/assignments",
      method: "PUT",
      cookies: owner,
      headers: { origin },
      payload: {
        scope: "zone:" + zone.id,
        kind: "user",
        principalId: editorId,
        role,
      },
    });
  expect((await grant("editor")).statusCode).toBe(204);
  await allowCommit(owner);
  const shared = await edit(owner, "shared", "Shared", "create");
  const share = "/" + shared.setId + "/co-editors/" + editorId;
  await manage(owner, share, "PUT");
  await manage(editor, "/" + shared.setId + "/current", "PUT");
  const before = await edit(editor, "shared", "Scoped Edit", "edit");
  const preview =
    "/api/change-sets/" + shared.setId + "/previews/" + String(before.revision);
  expect(
    (await replica.inject({ url: preview, cookies: editor })).statusCode,
  ).toBe(200);
  expect((await grant("viewer")).statusCode).toBe(204);
  expect((await post(replica, editor, before)).statusCode).toBe(403);
  expect((await object(editor, before.token, "revoked")).statusCode).toBe(403);
  expect((await list(editor)).sets).toEqual([]);
  expect((await workspace(editor)).changeSet).toBeNull();
  expect(
    (await replica.inject({ url: preview, cookies: editor })).statusCode,
  ).toBe(404);
  expect((await grant("editor")).statusCode).toBe(204);
  await manage(owner, share, "DELETE");
  expect((await list(editor)).sets).toEqual([]);
  expect(
    (await replica.inject({ url: preview, cookies: editor })).statusCode,
  ).toBe(404);
  expect(
    (await object(editor, before.token, "old-invitation")).statusCode,
  ).toBe(409);
  expect((await post(app, editor, before)).statusCode).toBe(404);
  const row = await db
    .selectFrom("rule_operation")
    .select("author_id")
    .where("set_id", "=", shared.setId)
    .orderBy("revision", "desc")
    .executeTakeFirstOrThrow();
  expect(row.author_id).toBe(editorId.toUpperCase());
  expect((await list(owner)).sets[0]?.authors).toContainEqual({
    id: row.author_id,
    edits: 1,
  });
  expect(
    (
      await sql`select from audit_entry where "tenantId"=${tenantId} and "actorId"=${ownerId} and action='removeCoeditor'`.execute(
        db,
      )
    ).rows,
  ).toHaveLength(1);
}, 30000);

it("requires the sharing partner's own Instance Editor grant for a Change set without Affected Zones", async () => {
  const owner = await session(randomUUID()),
    editorId = randomUUID(),
    editor = await session(editorId, false);
  const assign = (scope: string) =>
    app.inject({
      method: "PUT",
      url: "/api/access/assignments",
      cookies: owner,
      headers: { origin },
      payload: { scope, principalId: editorId, kind: "user", role: "editor" },
    });
  expect((await assign("zone:" + zone.id)).statusCode).toBe(204);
  await allowCommit(owner);
  await manage(owner, "", "POST");
  const draft = (await list(owner)).sets[0];
  if (!draft) throw new Error("Missing newly created Change set");
  await manage(owner, "/" + draft.id + "/co-editors/" + editorId, "PUT");
  await manage(editor, "/" + draft.id + "/current", "PUT");
  expect(
    (await object(editor, (await list(editor)).token, "unreferenced"))
      .statusCode,
  ).toBe(200);
  await readyPreview(editor);
  const edited = await workspace(editor);
  if (!edited.changeSet) throw new Error("Missing shared Edit");
  const request = {
    setId: draft.id,
    token: edited.token,
    revision: edited.changeSet.revision,
    description: "Unused Object",
  };
  const denied = await post(app, editor, request);
  expect(denied.statusCode).toBe(403);
  expect(denied.json()).toEqual({
    reason: "editorRequired",
    scopes: ["instance"],
  });
  expect((await assign("instance")).statusCode).toBe(204);
  await manage(owner, "", "POST");
  const otherSelection = (await workspace(owner)).changeSet;
  expect(otherSelection?.id).not.toBe(draft.id);
  expect((await post(replica, editor, request)).statusCode).toBe(201);
  expect((await workspace(owner)).changeSet).toMatchObject({
    id: otherSelection?.id,
    baseVersion: 1,
  });
}, 30000);

it("rebases a parked shared set, preserves both Authors, and restricts conflict resolution to an Author", async () => {
  const ownerId = randomUUID(),
    editorId = randomUUID(),
    readerId = randomUUID();
  const owner = await session(ownerId),
    editor = await session(editorId),
    reader = await session(readerId),
    publisher = await session(randomUUID());
  await allowCommit(owner);
  const shared = await edit(
    owner,
    "crossing",
    "Private draft",
    "create",
    {},
    false,
  );
  for (const id of [editorId, readerId])
    await manage(owner, "/" + shared.setId + "/co-editors/" + id, "PUT");
  await manage(editor, "/" + shared.setId + "/current", "PUT");
  await edit(
    editor,
    "contribution",
    "Partner contribution",
    "create",
    {},
    false,
  );
  await manage(owner, "", "POST");
  await manage(editor, "", "POST");
  const published = await edit(publisher, "crossing", "New baseline", "create");
  expect((await post(app, publisher, published)).statusCode).toBe(201);
  async function resolve(cookies: Cookies) {
    await manage(cookies, "/" + shared.setId + "/current", "PUT");
    const path = "/api/change-sets/current/conflicts";
    const state = (await replica.inject({ cookies, url: path })).json<{
      revision: number;
      token: string;
      conflicts: { id: string }[];
    }>();
    const conflict = state.conflicts[0];
    if (!conflict) throw new Error("Missing parked draft conflict");
    return app.inject({
      method: "POST",
      url: path + "/" + conflict.id,
      cookies,
      headers: { origin },
      payload: { revision: state.revision, token: state.token, choice: "ours" },
    });
  }
  expect((await resolve(reader)).statusCode).toBe(403);
  expect((await resolve(editor)).statusCode).toBe(204);
  const result = await workspace(editor);
  expect(result.rules.map((r) => r.name)).toEqual(
    expect.arrayContaining(["Private draft", "Partner contribution"]),
  );
  expect(
    await db
      .selectFrom("rule_operation")
      .select(["rule_id", "author_id"])
      .where("set_id", "=", shared.setId)
      .distinct()
      .orderBy("rule_id")
      .execute(),
  ).toEqual([
    { rule_id: "contribution", author_id: editorId },
    { rule_id: "crossing", author_id: ownerId },
  ]);
  expect((await workspace(owner)).changeSet).toMatchObject({
    revision: 0,
    baseVersion: 1,
  });
  await manage(owner, "/current", "DELETE");
  expect((await workspace(owner)).changeSet?.id).toBe(shared.setId);
}, 30000);

it("projects parked and retained shared edits and author counts with each editor's Coverage", async () => {
  const remote = await seedCoverage(db, zone);
  const ownerId = randomUUID(),
    editorId = randomUUID(),
    owner = await session(ownerId),
    editor = await session(editorId, false);
  const assigned = await app.inject({
    method: "PUT",
    url: "/api/access/assignments",
    cookies: owner,
    headers: { origin },
    payload: {
      scope: "zone:" + zone.id,
      kind: "user",
      principalId: editorId,
      role: "editor",
    },
  });
  expect(assigned.statusCode).toBe(204);
  await allowCommit(owner);
  await edit(owner, "local-edit", "Local edit", "create", {
    source: [zone.id],
    destination: [zone.id],
  });
  const hidden = await edit(owner, "hidden-edit", "Hidden edit", "create", {
    source: [remote.id],
    destination: [remote.id],
  });
  const shared = "/" + hidden.setId;
  await manage(owner, shared + "/co-editors/" + editorId, "PUT");
  const expected = [
    { id: shared.slice(1), editCount: 1, authors: [{ id: ownerId, edits: 1 }] },
  ];
  expect((await list(editor)).sets).toMatchObject(expected);
  await manage(editor, shared + "/current", "PUT");
  const preview =
    "/api/change-sets" + shared + "/previews/" + String(hidden.revision);
  async function verify() {
    const response = await replica.inject({ url: preview, cookies: editor });
    expect(response.statusCode, response.body).toBe(200);
    expect(
      response
        .json<{ artifact: { edits: { id: string }[] } }>()
        .artifact.edits.map((e) => e.id),
    ).toEqual(["local-edit"]);
    expect(response.body).not.toContain(remote.managedNsgId);
  }
  await verify();
  const summary = await replica.inject({
    url: "/api/change-sets/current/preview",
    cookies: editor,
  });
  expect(summary.json()).toMatchObject({
    editCount: 1,
    missingEditorScopes: ["zone:" + remote.id],
  });
  const denied = await post(replica, editor, {
    ...hidden,
    token: summary.json<{ token: string }>().token,
  });
  expect(denied.statusCode).toBe(403);
  expect(denied.json()).toEqual({
    reason: "editorRequired",
    scopes: ["zone:" + remote.id],
  });
  expect((await list(owner)).sets[0]?.editCount).toBe(2);
  await edit(owner, "later", "Later", "create", {
    source: [zone.id],
    destination: [zone.id],
  });
  await verify();
}, 30000);

it("projects shared Zone settings per editor and authorizes publication against the full draft", async () => {
  const owner = await session(randomUUID());
  const id = randomUUID();
  const editor = await session(id, false);
  await addSecondZone("hidden", "destination-enforced");
  await allowCommit(owner);
  expect(
    (
      await app.inject({
        url: "/api/access/assignments",
        method: "PUT",
        cookies: owner,
        headers: { origin },
        payload: {
          scope: "zone:" + zone.id,
          principalId: id,
          kind: "user",
          role: "editor",
        },
      })
    ).statusCode,
  ).toBe(204);
  await manage(owner, "", "POST");
  const [draft] = (await list(owner)).sets;
  if (!draft) throw new Error("Missing shared draft");
  await manage(owner, "/" + draft.id + "/co-editors/" + id, "PUT");
  await manage(editor, "/" + draft.id + "/current", "PUT");
  const save = async (cookies: Cookies, zoneId: string, prefix: string) => {
    const url = "/api/zones/" + zoneId + "/settings";
    const current = await replica.inject({ url, cookies });
    expect(current.statusCode).toBe(200);
    const { token, value } = current.json<{
      token: string;
      value: typeof zone.settings;
    }>();
    const saved = await app.inject({
      url,
      cookies,
      method: "PUT",
      headers: { origin },
      payload: {
        token,
        value: {
          ...value,
          egressPosture:
            value.egressPosture === "strict"
              ? "destination-enforced"
              : "strict",
          extraPrefixes: [prefix],
        },
      },
    });
    expect(saved.statusCode, saved.body).toBe(200);
  };
  await save(owner, "hidden", "10.251.1.0/24");
  await save(editor, zone.id, "10.252.1.0/24");
  expect(
    (
      await replica.inject({
        url: "/api/zones/hidden/settings",
        cookies: editor,
      })
    ).statusCode,
  ).toBe(404);
  expect(
    (
      await replica.inject({
        url: "/api/instance/internal-address-space",
        cookies: editor,
      })
    ).statusCode,
  ).toBe(403);
  expect((await list(editor)).sets[0]).toMatchObject({
    editCount: 1,
    authors: [{ id, edits: 1 }],
  });
  expect((await list(owner)).sets[0]?.editCount).toBe(2);
  await readyPreview(owner);
  const current = await workspace(editor);
  if (!current.changeSet) throw new Error("Missing shared settings");
  const request = {
    setId: draft.id,
    token: current.token,
    revision: current.changeSet.revision,
    description: "Publish shared settings",
  };
  const detail = await replica.inject({
    url:
      "/api/change-sets/" + draft.id + "/previews/" + String(request.revision),
    cookies: editor,
  });
  expect(detail.statusCode).toBe(200);
  expect(
    detail
      .json<{ artifact: { edits: { id: string }[] } }>()
      .artifact.edits.map((edit) => edit.id),
  ).toEqual([zone.id]);
  const result = await post(app, editor, request);
  expect(result.statusCode, result.body).toBe(403);
  expect(result.json()).toMatchObject({
    reason: "editorRequired",
    scopes: ["zone:hidden"],
  });
  const committed = await post(replica, owner, {
    ...request,
    token: (await workspace(owner)).token,
  });
  expect(committed.statusCode, committed.body).toBe(201);
}, 30000);

it("hands over a parked Change set, keeps the former owner as co-editor and lists its audited metadata", async () => {
  const ownerId = randomUUID(),
    recipientId = randomUUID();
  const unavailableId = randomUUID();
  await restartServer("app", {
    identityProvider: {
      ...options.identityProvider,
      directory: {
        ...graphDirectory(
          () => Promise.resolve("local-fixture"),
          async (input, init) => {
            const url = new URL(input instanceof Request ? input.url : input);
            if (
              init?.method !== "POST" ||
              !url.pathname.endsWith("/getMemberGroups")
            )
              return new Response(null, { status: 403 });
            const request = new Request(input, init);
            expect(await request.json()).toEqual({ securityEnabledOnly: true });
            if (
              url.pathname ===
              "/v1.0/users/" + unavailableId + "/getMemberGroups"
            )
              return new Response(null, { status: 503 });
            return url.pathname ===
              "/v1.0/users/" + recipientId + "/getMemberGroups"
              ? Response.json({ value: [] })
              : new Response(null, { status: 404 });
          },
        ),
        groups: () => Promise.resolve([]),
      },
    },
  });
  const owner = await session(ownerId);
  const people = await app.inject({
    url: "/api/change-sets/people?q=" + recipientId,
    cookies: owner,
  });
  expect(people.statusCode).toBe(200);
  expect(people.json()).toEqual([
    { id: recipientId, name: recipientId, kind: "user" },
  ]);
  const draft = await edit(
    owner,
    "handover",
    "Handover Rule",
    "create",
    {},
    false,
  );
  await manage(owner, "", "POST");
  const token = (await list(owner)).token;
  const path = "/" + draft.setId;
  const unknownId = randomUUID();
  for (const [editor, status] of [
    [unknownId, 422],
    [unavailableId, 503],
  ] as const) {
    expect(
      (
        await mutate(owner, path + "/owner", "PUT", token, {
          editor,
          expectedOwner: ownerId,
        })
      ).statusCode,
    ).toBe(status);
    expect((await list(owner)).sets).toContainEqual(
      expect.objectContaining({
        id: draft.setId,
        ownerId,
        coeditors: [],
      }),
    );
    expect(
      (
        await sql`select from user_preferences where tenant_id=${tenantId} and object_id=${editor}`.execute(
          db,
        )
      ).rows,
    ).toHaveLength(0);
  }
  expect(
    (
      await mutate(owner, path + "/owner", "PUT", token, {
        editor: recipientId,
        expectedOwner: ownerId,
      })
    ).statusCode,
  ).toBe(204);
  const recipient = await session(recipientId);
  const inbox = async () =>
    (await app.inject({ url: "/api/me/inbox", cookies: recipient })).json<
      { id: string; kind: string }[]
    >();
  expect(await inbox()).toContainEqual({ id: draft.setId, kind: "handover" });
  expect(
    (
      await mutate(owner, path + "/owner", "PUT", token, {
        editor: recipientId,
        expectedOwner: ownerId,
      })
    ).statusCode,
  ).toBe(204);
  expect(
    (
      await mutate(owner, path + "/owner", "PUT", token, {
        editor: randomUUID(),
        expectedOwner: ownerId,
      })
    ).statusCode,
  ).toBe(409);
  expect((await list(recipient)).sets).toContainEqual(
    expect.objectContaining({
      id: draft.setId,
      ownerId: recipientId,
      coeditors: [ownerId],
      current: false,
    }),
  );
  expect(
    (
      await mutate(owner, path + "/details", "PUT", token, {
        description: "Changed by the former owner",
        ticket: "OPS-129",
      })
    ).statusCode,
  ).toBe(204);
  const response = await replica.inject({
    url: "/api/change-sets?all=true",
    cookies: recipient,
  });
  expect(response.statusCode).toBe(200);
  expect(response.json<{ all: unknown[] }>().all).toContainEqual(
    expect.objectContaining({
      id: draft.setId,
      yours: true,
      state: "draft",
      ticket: "OPS-129",
    }),
  );
  const audit = await sql<{
    action: string;
  }>`select action from audit_entry where "setId"=${draft.setId}
    and action in ('handOverChangeSet','updateChangeSet') order by id`.execute(
    db,
  );
  expect(audit.rows.map((row) => row.action)).toEqual([
    "handOverChangeSet",
    "updateChangeSet",
  ]);
  await manage(recipient, path + "/current", "PUT");
  expect(await inbox()).not.toContainEqual({
    id: draft.setId,
    kind: "handover",
  });
});
