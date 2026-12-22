import { randomUUID } from "node:crypto";
import { assert, expect, it } from "vitest";
import { sql } from "kysely";
import type { RuleWorkspace } from "../../web/src/rule-api.js";
import { isChangeSetAuthor } from "../../../packages/db/src/change-sets.js";
import {
  addSecondZone,
  app,
  db,
  edit,
  envId,
  origin,
  post,
  readyPreview,
  session,
  zone,
  approvalKey,
  type Cookies,
} from "./publication-fixture.js";

function request(
  cookies: Cookies,
  url: string,
  payload?: object,
  method: "GET" | "POST" | "PUT" | "DELETE" = payload ? "POST" : "GET",
) {
  return app.inject({
    method,
    url,
    cookies,
    headers: { origin },
    ...(payload && { payload }),
  });
}
async function workspace(cookies: Cookies) {
  const response = await request(cookies, "/api/rule-base");
  expect(response.statusCode, response.body).toBe(200);
  return response.json<RuleWorkspace>();
}
function action(cookies: Cookies, edit: object): Promise<RuleWorkspace>;
function action(cookies: Cookies, edit: object, status: number): Promise<void>;
async function action(
  cookies: Cookies,
  edit: object,
  status = 200,
): Promise<RuleWorkspace | void> {
  const { token } = await workspace(cookies);
  const response = await request(cookies, "/api/folders/actions", {
    ...edit,
    token,
  });
  expect(response.statusCode, response.body).toBe(status);
  if (status === 200) return response.json<RuleWorkspace>();
}
async function grant(
  owner: Cookies,
  id: string,
  scope: string,
  role: string | null,
) {
  const result = await request(
    owner,
    "/api/access/assignments",
    { scope, principalId: id, kind: "user", ...(role && { role }) },
    role ? "PUT" : "DELETE",
  );
  expect(result.statusCode, result.body).toBe(204);
}
function commitRequest(state: RuleWorkspace) {
  if (!state.changeSet) throw new Error("Missing Change set");
  return {
    token: state.token,
    setId: state.changeSet.id,
    revision: state.changeSet.revision,
    description: "Folder layout test",
  };
}

it("commits empty Folders as a scoped editor and persists a personal close state", async () => {
  const owner = await session(randomUUID());
  const editorId = randomUUID();
  const editor = await session(editorId, false);
  await grant(owner, editorId, "zone:" + zone.id, "editor");
  await db.deleteFrom("deployed_state").execute();
  const state = await action(editor, {
    action: "create",
    name: "  Maintenance  ",
  });
  const [empty] = state.folders ?? [];
  assert(empty);
  expect(empty.name).toBe("Maintenance");
  expect((await workspace(owner)).folders).toEqual([]);
  await action(editor, { action: "create", name: "maintenance" }, 422);
  const closed = await request(
    editor,
    "/api/folders/view",
    { id: empty.id, closed: true },
    "PUT",
  );
  expect(closed.json()).toMatchObject({
    token: state.token,
    closedFolders: [empty.id],
  });
  await readyPreview(editor);
  expect(
    (await request(editor, "/api/change-sets/current/preview")).json(),
  ).toMatchObject({
    summary: { layoutOnly: true, nsgs: 0, steps: 0 },
  });
  const result = await post(app, editor, commitRequest(state));
  expect(result.statusCode, result.body).toBe(201);
  expect((await workspace(owner)).folders).toEqual([empty]);
  const exported = await request(owner, "/api/versions/1/export");
  expect(exported.json()).toMatchObject({ folders: [empty] });
  expect((await workspace(owner)).closedFolders).toEqual([]);
  expect((await workspace(editor)).closedFolders).toEqual([empty.id]);
  expect((await sql`select from arm_deployment`.execute(db)).rows).toHaveLength(
    0,
  );
  const secondState = await action(editor, {
    action: "create",
    name: "Services",
  });
  const second = secondState.folders?.at(-1);
  assert(second);
  const reordered = await action(editor, {
    action: "move",
    id: second.id,
    before: { kind: "folder", id: empty.id },
  });
  expect(reordered.folders?.map((folder) => folder.id)).toEqual([
    second.id,
    empty.id,
  ]);
  const removed = await action(editor, { action: "remove", id: second.id });
  await readyPreview(editor);
  expect((await post(app, editor, commitRequest(removed))).statusCode).toBe(
    201,
  );
  expect((await workspace(editor)).folders).toEqual([empty]);
  await grant(owner, editorId, "zone:" + zone.id, "viewer");
  expect(
    (
      await request(
        editor,
        "/api/folders/view",
        { id: empty.id, closed: false },
        "PUT",
      )
    ).statusCode,
  ).toBe(200);
  await action(editor, { action: "remove", id: empty.id }, 403);
  await sql`update instance_recovery set since=clock_timestamp()`.execute(db);
  const next = await sql<{
    id: string;
  }>`select nextval('folder_id_seq')::text as id`.execute(db);
  expect(Number(next.rows[0]?.id)).toBeGreaterThan(Number(empty.id) + 10000);
});

it("keeps a reviewed Folder rename and resets approval when its Rules move across an overlapping Rule", async () => {
  const owner = await session(randomUUID());
  const reviewerId = randomUUID(),
    reviewer = await session(reviewerId, false);
  await grant(owner, reviewerId, "environment:" + envId, "approver");
  await edit(
    owner,
    "folder-first",
    "First allow",
    "create",
    { action: "allow" },
    false,
  );
  await edit(owner, "folder-second", "Second deny", "create", {}, false);
  await edit(owner, "folder-third", "Third deny", "create", {}, false);
  const created = await action(owner, {
    action: "create",
    name: "Traffic",
    before: { kind: "rule", id: "folder-first" },
  });
  const [folder] = created.folders ?? [];
  assert(folder);
  const id = folder.id;
  const placed = await action(owner, {
    action: "place",
    folderId: id,
    ids: ["folder-second", "folder-first"],
  });
  expect(placed.rules.map((rule) => rule.id)).toEqual([
    "folder-first",
    "folder-second",
    "folder-third",
  ]);
  const prior = commitRequest(placed);
  await readyPreview(owner);
  const path = "/api/change-sets/" + prior.setId;
  const list = (await request(owner, "/api/change-sets")).json<{
    token: string;
  }>();
  expect(
    (
      await request(
        owner,
        path + "/details",
        { token: list.token, description: "Traffic order", ticket: "" },
        "PUT",
      )
    ).statusCode,
  ).toBe(204);
  const submit = await request(owner, path + "/decision", {
    revision: prior.revision,
    decision: "submit",
  });
  expect(submit.statusCode, submit.body).toBe(204);
  const approval = await request(reviewer, path + "/decision", {
    revision: prior.revision,
    decision: "approve",
    approvalKey: await approvalKey(reviewer, path, prior.revision),
  });
  expect(approval.statusCode, approval.body).toBe(204);
  const nsGChanges = async (revision: number) => {
    const response = await request(
      owner,
      path + "/previews/" + String(revision),
    );
    expect(response.statusCode, response.body).toBe(200);
    return response.json<{ artifact: { preview: { nsgs: unknown[] } } }>()
      .artifact.preview.nsgs;
  };
  const before = await nsGChanges(prior.revision);
  const renamed = await action(owner, {
    action: "rename",
    id,
    name: "Reviewed traffic",
  });
  await readyPreview(owner);
  expect(
    (await request(owner, "/api/change-sets/current/preview")).json(),
  ).toMatchObject({
    folderEditsSinceApproval: [{ name: "Reviewed traffic", verb: "edit" }],
  });
  const retained =
    await sql`select from change_set_approval where set_id=${prior.setId} and invalidated_at is null`.execute(
      db,
    );
  expect(retained.rows.length).toBeGreaterThan(0);
  const submitted = await sql<{
    revision: number;
  }>`select revision from change_set_submission
    where set_id=${prior.setId} and not policy_pending`.execute(db);
  expect(submitted.rows).toEqual([
    { revision: commitRequest(renamed).revision },
  ]);
  expect(commitRequest(renamed).revision).toBeGreaterThan(prior.revision);
  expect(await nsGChanges(commitRequest(renamed).revision)).toEqual(before);
  const outside = await action(owner, {
    action: "place",
    folderId: null,
    ids: ["folder-second"],
  });
  expect(outside.rules.map((rule) => rule.id)).toEqual([
    "folder-first",
    "folder-second",
    "folder-third",
  ]);
  expect(outside.ruleFolders).toEqual({ "folder-first": id });
  await action(owner, {
    action: "place",
    folderId: id,
    ids: ["folder-second"],
  });
  const moved = await action(owner, { action: "move", id });
  expect(moved.rules.map((rule) => rule.id)).toEqual([
    "folder-third",
    "folder-first",
    "folder-second",
  ]);
  expect(moved.ruleNumbers).toEqual({
    "folder-third": 1,
    "folder-first": 2,
    "folder-second": 3,
  });
  await readyPreview(owner);
  expect(await nsGChanges(commitRequest(moved).revision)).not.toEqual(before);
  const artifact = await request(
    owner,
    path + "/previews/" + String(commitRequest(moved).revision),
  );
  const result = artifact.json<{
    artifact: {
      preview: { affectedZoneIds: string[] };
      edits: { kind: string; id: string; verb: string }[];
    };
  }>().artifact;
  expect(result.preview.affectedZoneIds).toEqual([zone.id]);
  expect(
    result.edits
      .filter(({ kind, verb }) => kind === "rule" && verb === "move")
      .map(({ id }) => id),
  ).toEqual(["folder-first", "folder-second"]);
  const blocked = await post(app, owner, commitRequest(moved));
  expect(blocked.json()).toMatchObject({ reason: "approvalRequired" });
}, 20000);

it("projects Folders through live Scope grants, keeping original Rule numbers", async () => {
  await addSecondZone("hidden-zone");
  const owner = await session(randomUUID());
  const id = randomUUID(),
    reader = await session(id, false);
  await grant(owner, id, "zone:" + zone.id, "editor");
  await grant(owner, id, "zone:" + "hidden-zone", "viewer");
  await edit(owner, "hidden-rule", "Hidden rule", "create", {
    source: ["hidden-zone"],
    destination: ["hidden-zone"],
  });
  await edit(owner, "visible-rule", "Visible rule", "create", {
    destination: [zone.id],
  });
  const firstFolderState = await action(owner, {
    action: "create",
    name: "First folder",
    before: { kind: "rule", id: "hidden-rule" },
  });
  const [a] = firstFolderState.folders ?? [];
  assert(a);
  await action(owner, {
    action: "place",
    folderId: a.id,
    ids: ["hidden-rule"],
  });
  const emptyFolderState = await action(owner, {
    action: "create",
    name: "Empty folder",
  });
  const b = emptyFolderState.folders?.at(-1);
  assert(b);
  const state = await workspace(owner);
  // Test the covering projection against the published layout without enqueuing
  // Azure work for the independent scope fixture.
  await db
    .insertInto("rule_base_value")
    .values([
      ...(state.folders ?? []).map((folder) => ({
        id: folder.id,
        kind: "folder" as const,
        first_version: 0,
        end_version: null,
        value: JSON.stringify(folder),
      })),
      ...state.rules.flatMap((rule, position) => [
        {
          id: rule.id,
          kind: "rule" as const,
          first_version: 0,
          end_version: null,
          value: JSON.stringify(rule),
        },
        {
          id: rule.id,
          kind: "placement" as const,
          first_version: 0,
          end_version: null,
          value: JSON.stringify({
            position,
            folderId: state.ruleFolders?.[rule.id],
          }),
        },
      ]),
    ])
    .execute();
  expect((await workspace(reader)).folders?.map((folder) => folder.id)).toEqual(
    [a.id, b.id],
  );
  await grant(owner, id, "zone:" + "hidden-zone", null);
  const restricted = await workspace(reader);
  expect(restricted.folders?.map((folder) => folder.id)).toEqual([b.id]);
  expect(restricted.ruleNumbers).toEqual({ "visible-rule": 2 });
  expect(restricted.ruleFolders).toEqual({});
  await action(
    reader,
    { action: "rename", id: a.id, name: "Unavailable" },
    404,
  );
  expect(
    (
      await request(
        reader,
        "/api/folders/view",
        { id: a.id, closed: true },
        "PUT",
      )
    ).statusCode,
  ).toBe(404);
});

it("keeps Folders contiguous after a legacy bulk move and inserts under the last member", async () => {
  const editor = await session(randomUUID());
  for (const id of ["A", "B", "X"])
    await edit(editor, id, id, "create", { enabled: false });
  const first = await action(editor, {
    action: "create",
    name: "F",
    before: { kind: "rule", id: "A" },
  });
  const [folder] = first.folders ?? [];
  assert(folder);
  await action(editor, {
    action: "place",
    ids: ["A", "B"],
    folderId: folder.id,
  });
  const state = await action(editor, {
    action: "create",
    name: "E",
    before: { kind: "rule", id: "X" },
  });
  const empty = state.folders?.at(-1);
  assert(empty);
  async function move(ids: string[], target: string) {
    const response = await request(editor, "/api/rules/actions", {
      token: (await workspace(editor)).token,
      verb: "move",
      side: "after",
      ids,
      target,
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json<RuleWorkspace>();
  }
  await move(["X"], "A");
  const moved = await move(["B", "A"], "X");
  expect(moved.rules.map(({ id }) => id)).toEqual(["X", "A", "B"]);
  expect(moved.folders).toEqual([
    { ...folder, position: 0 },
    { ...empty, position: 4 },
  ]);
  expect(moved.ruleFolders).toEqual({
    A: folder.id,
    B: folder.id,
    X: folder.id,
  });
  const last = moved.rules.at(-1);
  assert(last);
  const created = await request(
    editor,
    "/api/rules/C",
    {
      token: moved.token,
      verb: "create",
      after: "B",
      rule: { ...last, id: "C", name: "C" },
    },
    "PUT",
  );
  expect(created.statusCode, created.body).toBe(200);
  const fresh = await workspace(editor);
  expect(fresh.ruleFolders).toMatchObject({ C: folder.id });
  expect(fresh.folders?.at(-1)?.position).toBe(5);
});

it("publishes a Folder move without a Deployment and rebases another Author’s private Folder", async () => {
  const editor = await session(randomUUID()),
    other = await session(randomUUID());
  const level = (value: string) =>
    request(editor, "/api/instance/approval", { level: value }, "PUT");
  expect((await level("none")).statusCode).toBe(204);
  const live = await edit(editor, "live", "Live rule", "create", {}, false);
  await edit(editor, "A", "Disabled A", "create", { enabled: false }, false);
  await edit(editor, "B", "Disabled B", "create", { enabled: false }, false);
  const created = await action(editor, {
    action: "create",
    name: "F",
    before: { kind: "rule", id: "A" },
  });
  const [folder] = created.folders ?? [];
  assert(folder);
  const placed = await action(editor, {
    action: "place",
    folderId: folder.id,
    ids: ["A"],
  });
  await readyPreview(editor);
  const first = await post(app, editor, { ...live, ...commitRequest(placed) });
  expect(first.statusCode, first.body).toBe(201);
  expect((await level("four-eyes")).statusCode).toBe(204);
  const parked = await action(other, {
    action: "create",
    name: "Private parked",
  });
  const moved = await action(editor, { action: "move", id: folder.id });
  expect(moved.rules.map(({ id }) => id)).toEqual(["live", "B", "A"]);
  await readyPreview(editor);
  expect(
    (await request(editor, "/api/change-sets/current/preview")).json(),
  ).toMatchObject({
    summary: { layoutOnly: true, nsgs: 0, steps: 0 },
  });
  const committed = await post(app, editor, commitRequest(moved));
  expect(committed.statusCode, committed.body).toBe(201);
  const jobs =
    await sql`select version,status from arm_deployment order by version`.execute(
      db,
    );
  expect(jobs.rows).toEqual([{ version: 1, status: "queued" }]);
  const rebased = await workspace(other);
  expect(rebased.token).not.toBe(parked.token);
  expect(rebased.folders?.map(({ name }) => name)).toEqual([
    "Private parked",
    "F",
  ]);
  expect(rebased.rules.map(({ id }) => id)).toEqual(["live", "B", "A"]);
  await readyPreview(other);
  const published = await post(app, other, commitRequest(rebased));
  expect(published.statusCode, published.body).toBe(201);
}, 20000);

it("retains approval for a Folder move with identical compiled NSGs in a mixed draft", async () => {
  const editor = await session(randomUUID());
  const approverId = randomUUID();
  const approver = await session(approverId, false);
  await grant(editor, approverId, "environment:" + envId, "approver");
  await edit(editor, "A", "Disabled A", "create", { enabled: false }, false);
  await edit(editor, "B", "Disabled B", "create", { enabled: false }, false);
  await edit(editor, "live", "Live rule", "create", {}, false);
  const first = await action(editor, {
    action: "create",
    name: "F",
    before: { kind: "rule", id: "A" },
  });
  const [folder] = first.folders ?? [];
  assert(folder);
  const placed = await action(editor, {
    action: "place",
    folderId: folder.id,
    ids: ["A"],
  });
  await readyPreview(editor);
  const { setId, revision, description } = commitRequest(placed);
  const path = "/api/change-sets/" + setId;
  const list = (await request(editor, "/api/change-sets")).json<{
    token: string;
  }>();
  expect(
    (
      await request(
        editor,
        path + "/details",
        { token: list.token, description, ticket: "" },
        "PUT",
      )
    ).statusCode,
  ).toBe(204);
  expect(
    (
      await request(editor, path + "/decision", {
        revision,
        decision: "submit",
      })
    ).statusCode,
  ).toBe(204);
  expect(
    (
      await request(approver, path + "/decision", {
        revision,
        decision: "approve",
        approvalKey: await approvalKey(approver, path, revision),
      })
    ).statusCode,
  ).toBe(204);
  const moved = await action(editor, {
    action: "move",
    id: folder.id,
    before: { kind: "rule", id: "live" },
  });
  expect(moved.rules.map(({ id }) => id)).toEqual(["B", "A", "live"]);
  await readyPreview(editor);
  const published = await post(app, editor, commitRequest(moved));
  expect(published.statusCode, published.body).toBe(201);
  const rows =
    await sql`select a.revision as "approvedRevision",u.revision as "submittedRevision"
    from change_set_approval a join change_set_submission u using(set_id)
    where a.set_id=${setId} and a.invalidated_at is null`.execute(db);
  expect(rows.rows).toEqual([
    {
      approvedRevision: revision,
      submittedRevision: commitRequest(moved).revision,
    },
  ]);
});

it("restores the Folder layout as a new Version without a Deployment", async () => {
  const owner = await session(randomUUID());
  const original = await action(owner, {
    action: "create",
    name: "Original",
  });
  const folder = original.folders?.[0];
  assert(folder);
  await readyPreview(owner);
  expect((await post(app, owner, commitRequest(original))).statusCode).toBe(
    201,
  );

  await action(owner, { action: "rename", id: folder.id, name: "Renamed" });
  const newer = await action(owner, { action: "create", name: "Later" });
  await readyPreview(owner);
  expect((await post(app, owner, commitRequest(newer))).statusCode).toBe(201);

  const proposal = await request(owner, "/api/versions/1/restore");
  expect(proposal.json()).toMatchObject({ head: 2, hasEdits: true, edits: 2 });
  const restored = await request(owner, "/api/versions/1/restore", {
    head: 2,
    zoneIds: [],
  });
  expect(restored.statusCode, restored.body).toBe(201);
  const draft = await workspace(owner);
  expect(draft.folders).toEqual([folder]);
  await readyPreview(owner);
  expect((await post(app, owner, commitRequest(draft))).statusCode).toBe(201);

  expect((await request(owner, "/api/versions/2/export")).json()).toMatchObject(
    {
      folders: newer.folders,
    },
  );
  expect((await request(owner, "/api/versions/3/export")).json()).toMatchObject(
    {
      folders: [folder],
    },
  );
  expect((await sql`select from arm_deployment`.execute(db)).rows).toHaveLength(
    0,
  );
}, 30_000);

it("reverts both the name and header position changed by a Restore", async () => {
  const owner = await session(randomUUID());
  const publish = async (state: RuleWorkspace) => {
    await readyPreview(owner);
    const result = await post(app, owner, commitRequest(state));
    expect(result.statusCode, result.body).toBe(201);
  };
  expect(
    (await request(owner, "/api/instance/approval", { level: "none" }, "PUT"))
      .statusCode,
  ).toBe(204);
  await edit(owner, "A", "A", "create", { enabled: false }, false);
  const original = await action(owner, {
    action: "create",
    name: "Original",
    before: { kind: "rule", id: "A" },
  });
  const folder = original.folders?.[0];
  assert(folder);
  expect(folder.position).toBe(0);
  await publish(original);
  await action(owner, { action: "rename", id: folder.id, name: "Renamed" });
  const moved = await action(owner, { action: "move", id: folder.id });
  expect(moved.folders).toEqual([{ ...folder, name: "Renamed", position: 1 }]);
  await publish(moved);

  const restore = await request(owner, "/api/versions/1/restore", {
    head: 2,
    zoneIds: [],
  });
  expect(restore.statusCode, restore.body).toBe(201);
  const restored = await workspace(owner);
  expect(restored.folders).toEqual(original.folders);
  await publish(restored);

  const revert = await request(owner, "/api/versions/3/revert", {
    head: 3,
    zoneIds: [],
  });
  expect(revert.statusCode, revert.body).toBe(201);
  const reverted = await workspace(owner);
  expect(reverted.folders).toEqual(moved.folders);
  await publish(reverted);
  expect((await request(owner, "/api/versions/4/export")).json()).toMatchObject(
    { folders: moved.folders },
  );
}, 35_000);

it("keeps a Folder that a Restore moved back in its place during Rebase", async () => {
  const owner = await session(randomUUID());
  const other = await session(randomUUID());
  const publish = async (cookies: Cookies) => {
    await readyPreview(cookies);
    const result = await post(
      app,
      cookies,
      commitRequest(await workspace(cookies)),
    );
    expect(result.statusCode, result.body).toBe(201);
  };
  expect(
    (await request(owner, "/api/instance/approval", { level: "none" }, "PUT"))
      .statusCode,
  ).toBe(204);
  for (const id of ["A", "B", "C", "D", "E"])
    await edit(owner, id, id, "create", { enabled: false }, false);
  const { folders } = await action(owner, {
    action: "create",
    name: "Moved",
    before: { kind: "rule", id: "A" },
  });
  const id = folders?.[0]?.id;
  await action(owner, {
    action: "place",
    ids: ["A", "B"],
    folderId: id,
  });
  await publish(owner);
  const first = await workspace(owner);
  await action(owner, { action: "move", id });
  await publish(owner);

  const restore = await request(owner, "/api/versions/1/restore", {
    head: 2,
    zoneIds: [],
  });
  expect(restore.statusCode, restore.body).toBe(201);
  await edit(other, "E", "Unrelated", "edit", { enabled: false }, false);
  await publish(other);
  const rebased = await workspace(owner);
  expect(rebased.rules.map((rule) => rule.id)).toEqual(
    first.rules.map((rule) => rule.id),
  );
  expect(rebased.folders).toEqual(first.folders);
  expect(rebased.ruleFolders).toEqual(first.ruleFolders);
}, 35_000);

it.each([
  { change: "placed in", order: ["E", "B", "X"], members: ["B"] },
  {
    change: "taken out of",
    order: ["A", "E", "B", "X"],
    members: ["A", "E", "B"],
  },
])(
  "keeps a restored Rule that was $change a Folder in its place during Rebase",
  async ({ change, order, members }) => {
    const owner = await session(randomUUID());
    const other = await session(randomUUID());
    const publish = async (cookies: Cookies) => {
      await readyPreview(cookies);
      const result = await post(
        app,
        cookies,
        commitRequest(await workspace(cookies)),
      );
      expect(result.statusCode, result.body).toBe(201);
    };
    expect(
      (await request(owner, "/api/instance/approval", { level: "none" }, "PUT"))
        .statusCode,
    ).toBe(204);
    for (const id of order)
      await edit(
        owner,
        id,
        id,
        "create",
        { action: id === "E" ? "deny" : "allow" },
        false,
      );
    const { folders } = await action(owner, {
      action: "create",
      name: "Folder",
      before: { kind: "rule", id: members[0] },
    });
    const id = folders?.[0]?.id;
    assert(id);
    await action(owner, { action: "place", ids: members, folderId: id });
    await publish(owner);
    const first = await workspace(owner);
    expect(first.rules.map((rule) => rule.id)).toEqual(order);
    const changed = await action(owner, {
      action: "place",
      ids: ["E"],
      ...(change === "placed in"
        ? { folderId: id }
        : { folderId: null, before: { kind: "rule", id: "X" } }),
    });
    expect(changed.rules.map((rule) => rule.id)).toEqual(
      order.filter((rule) => rule !== "E").toSpliced(-1, 0, "E"),
    );
    await publish(owner);

    const restore = await request(owner, "/api/versions/1/restore", {
      head: 2,
      zoneIds: [],
    });
    expect(restore.statusCode, restore.body).toBe(201);
    await edit(
      other,
      "X",
      "Unrelated",
      "edit",
      { action: "allow", comment: "Unrelated" },
      false,
    );
    await publish(other);
    const expectRestored = async () => {
      const state = await workspace(owner);
      expect(state.rules.map((rule) => rule.id)).toEqual(order);
      expect(state.folders).toEqual(first.folders);
      expect(state.ruleFolders).toEqual(first.ruleFolders);
    };
    await expectRestored();
    expect(
      (await request(owner, "/api/change-sets/current/conflicts")).json(),
    ).toMatchObject({ conflicts: [] });
    await publish(owner);
    await expectRestored();
  },
  35_000,
);

it("keeps a Rule outside the Folder it left when Rebase moves that Folder", async () => {
  const owner = await session(randomUUID());
  const other = await session(randomUUID());
  const publish = async (cookies: Cookies) => {
    await readyPreview(cookies);
    const result = await post(
      app,
      cookies,
      commitRequest(await workspace(cookies)),
    );
    expect(result.statusCode, result.body).toBe(201);
  };
  expect(
    (await request(owner, "/api/instance/approval", { level: "none" }, "PUT"))
      .statusCode,
  ).toBe(204);
  for (const id of ["X", "A", "E"])
    await edit(owner, id, id, "create", { enabled: false }, false);
  const { folders } = await action(owner, {
    action: "create",
    name: "Moved",
    before: { kind: "rule", id: "A" },
  });
  const id = folders?.[0]?.id;
  assert(id);
  await action(owner, { action: "place", ids: ["A", "E"], folderId: id });
  await publish(owner);

  await action(owner, { action: "place", ids: ["E"], folderId: null });
  const draft = await action(owner, {
    action: "move",
    id,
    before: { kind: "rule", id: "X" },
  });
  expect(draft.rules.map((rule) => rule.id)).toEqual(["A", "X", "E"]);
  expect(draft.ruleFolders).toEqual({ A: id });
  await edit(other, "X", "Unrelated", "edit", { enabled: false }, false);
  await publish(other);
  const rebased = await workspace(owner);
  expect(rebased.rules.map((rule) => rule.id)).toEqual(["A", "X", "E"]);
  expect(rebased.folders).toEqual(draft.folders);
  expect(rebased.ruleFolders).toEqual(draft.ruleFolders);
}, 35_000);

it("reverts a Folder rename and keeps the Folder from a newer Version", async () => {
  const owner = await session(randomUUID());
  const first = await action(owner, { action: "create", name: "Original" });
  const original = first.folders?.[0];
  assert(original);
  const publish = async (state: RuleWorkspace) => {
    await readyPreview(owner);
    const response = await post(app, owner, commitRequest(state));
    expect(response.statusCode, response.body).toBe(201);
  };
  await publish(first);
  await publish(
    await action(owner, {
      action: "rename",
      id: original.id,
      name: "Renamed",
    }),
  );
  const latest = await action(owner, { action: "create", name: "Independent" });
  await publish(latest);
  const response = await request(owner, "/api/versions/2/revert", {
    head: 3,
    zoneIds: [],
  });
  expect(response.statusCode, response.body).toBe(201);
  const draft = await workspace(owner);
  expect(draft.folders?.map(({ name }) => name)).toEqual([
    "Original",
    "Independent",
  ]);
  await publish(draft);
  expect((await request(owner, "/api/versions/4/export")).json()).toMatchObject(
    {
      folders: draft.folders,
    },
  );
}, 35_000);

it("asks how to restore a removed Folder when newer Rules split its former run", async () => {
  const owner = await session(randomUUID());
  expect(
    (await request(owner, "/api/instance/approval", { level: "none" }, "PUT"))
      .statusCode,
  ).toBe(204);
  for (const id of ["A", "B", "X"])
    await edit(owner, id, id, "create", { enabled: false }, false);
  const withFolder = await action(owner, {
    action: "create",
    name: "Original",
    before: { kind: "rule", id: "A" },
  });
  const folder = withFolder.folders?.[0];
  assert(folder);
  const publish = async (state: RuleWorkspace) => {
    await readyPreview(owner);
    const response = await post(app, owner, commitRequest(state));
    expect(response.statusCode, response.body).toBe(201);
  };
  await publish(
    await action(owner, {
      action: "place",
      ids: ["A", "B"],
      folderId: folder.id,
    }),
  );
  await publish(await action(owner, { action: "remove", id: folder.id }));
  const moved = await request(owner, "/api/rules/actions", {
    token: (await workspace(owner)).token,
    verb: "move",
    side: "after",
    ids: ["X"],
    target: "A",
  });
  expect(moved.statusCode, moved.body).toBe(200);
  await publish(moved.json<RuleWorkspace>());

  const path = "/api/versions/2/revert";
  expect((await request(owner, path)).json()).toMatchObject({
    head: 3,
    folders: [{ id: folder.id, name: folder.name, count: 1 }],
  });
  const selection = { head: 3, zoneIds: [] };
  expect((await request(owner, path, selection)).json()).toMatchObject({
    reason: "historyConflict",
  });
  expect(
    (
      await request(owner, path, {
        ...selection,
        folders: { [folder.id]: "leave" },
      })
    ).json(),
  ).toMatchObject({ reason: "noChanges" });
  const restored = await request(owner, path, {
    ...selection,
    folders: { [folder.id]: "restore" },
  });
  expect(restored.statusCode, restored.body).toBe(201);
  const draft = await workspace(owner);
  expect(draft.rules.map(({ id }) => id)).toEqual(["A", "X", "B"]);
  expect(draft.ruleFolders).toEqual({ A: folder.id });
  await publish(draft);
}, 40_000);

/** A committed Folder F with A and B, X behind it, then A moved behind B. */
async function reorderedFolder(owner: Cookies) {
  expect(
    (await request(owner, "/api/instance/approval", { level: "none" }, "PUT"))
      .statusCode,
  ).toBe(204);
  const publish = async () => {
    await readyPreview(owner);
    const response = await post(
      app,
      owner,
      commitRequest(await workspace(owner)),
    );
    expect(response.statusCode, response.body).toBe(201);
  };
  const history = async (path: string, head: number) => {
    const response = await request(owner, "/api/versions/" + path, {
      head,
      zoneIds: [],
    });
    expect(response.statusCode, response.body).toBe(201);
  };
  for (const id of ["A", "B", "X"])
    await edit(owner, id, id, "create", { enabled: false }, false);
  const created = await action(owner, {
    action: "create",
    name: "F",
    before: { kind: "rule", id: "A" },
  });
  const folder = created.folders?.[0];
  assert(folder);
  await action(owner, {
    action: "place",
    ids: ["A", "B"],
    folderId: folder.id,
  });
  await publish();
  const original = await layout(owner);
  const moved = await request(owner, "/api/rules/actions", {
    token: (await workspace(owner)).token,
    verb: "move",
    side: "after",
    ids: ["A"],
    target: "B",
  });
  expect(moved.statusCode, moved.body).toBe(200);
  await publish();
  return { folder, original, publish, history };
}
async function layout(cookies: Cookies) {
  const { rules, folders, ruleFolders } = await workspace(cookies);
  return { rules: rules.map(({ id }) => id), folders, ruleFolders };
}

it.each(["1/restore", "2/revert"])(
  "keeps a reordered edge Rule in its Folder on %s",
  async (path) => {
    const owner = await session(randomUUID());
    const { folder, original, publish, history } = await reorderedFolder(owner);
    expect(original).toEqual({
      rules: ["A", "B", "X"],
      folders: [folder],
      ruleFolders: { A: folder.id, B: folder.id },
    });
    await history(path, 2);
    expect(await layout(owner)).toEqual(original);
    // The placement says it all: no Folder edit joins the draft.
    const { rows } =
      await sql`select from folder_operation f join current_change_set c using(set_id)`.execute(
        db,
      );
    expect(rows).toEqual([]);
    await publish();
    expect(await layout(owner)).toEqual(original);
  },
  60_000,
);

it("keeps a reverted Rule in the Folder that a later Commit gave it", async () => {
  const owner = await session(randomUUID());
  const { folder, publish, history } = await reorderedFolder(owner);
  const { folders } = await action(owner, {
    action: "create",
    name: "Later",
    before: { kind: "rule", id: "X" },
  });
  const later = folders?.find(({ name }) => name === "Later");
  assert(later);
  await action(owner, { action: "place", ids: ["A"], folderId: later.id });
  await publish();
  await history("2/revert", 3);
  expect(await layout(owner)).toMatchObject({
    rules: ["A", "B", "X"],
    folders: [{ id: later.id }, { id: folder.id }],
    ruleFolders: { A: later.id, B: folder.id },
  });
}, 60_000);

it("reports a conflict instead of splitting a Folder that a later Commit filled", async () => {
  const owner = await session(randomUUID());
  const { publish } = await reorderedFolder(owner);
  const { folders } = await action(owner, {
    action: "create",
    name: "Later",
    before: { kind: "rule", id: "X" },
  });
  const later = folders?.find(({ name }) => name === "Later");
  await action(owner, {
    action: "place",
    ids: ["A", "X"],
    folderId: later?.id,
  });
  await publish();
  const path = "/api/versions/2/revert";
  const refused = {
    status: 409,
    body: { reason: "historyConflict", id: later?.id },
  };
  for (const payload of [undefined, { head: 3, zoneIds: [] }]) {
    const response = await request(owner, path, payload);
    expect({
      status: response.statusCode,
      body: response.json<unknown>(),
    }).toEqual(refused);
  }
}, 60_000);

it("resolves concurrent Folder renames with the current Draft token", async () => {
  const owner = await session(randomUUID());
  const other = await session(randomUUID());
  const first = await action(owner, { action: "create", name: "Shared" });
  const folder = first.folders?.[0];
  assert(folder);
  const publish = async (actor: Cookies, state: RuleWorkspace) => {
    await readyPreview(actor);
    const response = await post(app, actor, commitRequest(state));
    expect(response.statusCode, response.body).toBe(201);
  };
  await publish(owner, first);
  const old = await action(other, {
    action: "rename",
    id: folder.id,
    name: "Local name",
  });
  const newer = await action(owner, {
    action: "rename",
    id: folder.id,
    name: "Published name",
  });
  await publish(owner, newer);

  const path = "/api/change-sets/current/conflicts";
  const report = (await request(other, path)).json<{
    token: string;
    revision: number;
    conflicts: { id: string; kind: string; ours: unknown; theirs: unknown }[];
  }>();
  expect(report.conflicts).toMatchObject([
    {
      kind: "folder",
      ours: { name: "Local name" },
      theirs: { name: "Published name" },
    },
  ]);
  const conflict = report.conflicts[0];
  assert(conflict);
  const decision = { choice: "theirs", revision: report.revision };
  expect(
    (
      await request(other, path + "/" + conflict.id, {
        ...decision,
        token: old.token,
      })
    ).statusCode,
  ).toBe(409);
  expect(
    (
      await request(other, path + "/" + conflict.id, {
        ...decision,
        token: report.token,
      })
    ).statusCode,
  ).toBe(204);
  expect((await request(other, path)).json()).toMatchObject({ conflicts: [] });
  expect((await workspace(other)).folders).toEqual(newer.folders);
}, 40_000);

it("keeps the Rule outside with a notice when its Folder is removed during Rebase", async () => {
  const owner = await session(randomUUID());
  const other = await session(randomUUID());
  expect(
    (await request(owner, "/api/instance/approval", { level: "none" }, "PUT"))
      .statusCode,
  ).toBe(204);
  await edit(owner, "A", "A", "create", { enabled: false }, false);
  const draft = await action(owner, {
    action: "create",
    name: "Temporary",
    before: { kind: "rule", id: "A" },
  });
  const folder = draft.folders?.[0];
  assert(folder);
  const publish = async (actor: Cookies, state: RuleWorkspace) => {
    await readyPreview(actor);
    const response = await post(app, actor, commitRequest(state));
    expect(response.statusCode, response.body).toBe(201);
  };
  await publish(owner, draft);
  await action(other, { action: "place", ids: ["A"], folderId: folder.id });
  await publish(
    owner,
    await action(owner, { action: "remove", id: folder.id }),
  );
  const result = await workspace(other);
  expect(result.folders).toEqual([]);
  expect(result.ruleFolders).toEqual({});
  expect(result.rules.map(({ id }) => id)).toEqual(["A"]);
  expect(result.folderPlacementNotices).toEqual(["A"]);
  expect(
    (await request(other, "/api/change-sets/current/conflicts")).json(),
  ).toMatchObject({ conflicts: [] });
}, 40_000);

it("resolves concurrent placements of the same Rule into different Folders", async () => {
  const owner = await session(randomUUID());
  const other = await session(randomUUID());
  expect(
    (await request(owner, "/api/instance/approval", { level: "none" }, "PUT"))
      .statusCode,
  ).toBe(204);
  await edit(owner, "A", "A", "create", { enabled: false }, false);
  await action(owner, { action: "create", name: "Local Folder" });
  const base = await action(owner, {
    action: "create",
    name: "Published Folder",
  });
  const [local, remote] = base.folders ?? [];
  assert(local);
  assert(remote);
  const publish = async (state: RuleWorkspace) => {
    await readyPreview(owner);
    const response = await post(app, owner, commitRequest(state));
    expect(response.statusCode, response.body).toBe(201);
  };
  await publish(base);
  await action(other, { action: "place", ids: ["A"], folderId: local.id });
  await publish(
    await action(owner, { action: "place", ids: ["A"], folderId: remote.id }),
  );
  const path = "/api/change-sets/current/conflicts";
  const report = (await request(other, path)).json<{
    token: string;
    revision: number;
    conflicts: { id: string }[];
  }>();
  expect(report.conflicts).toMatchObject([
    {
      kind: "folder",
      peer: "A",
      ours: { id: local.id },
      theirs: { id: remote.id },
    },
  ]);
  const conflict = report.conflicts[0];
  assert(conflict);
  const resolved = await request(other, path + "/" + conflict.id, {
    choice: "theirs",
    revision: report.revision,
    token: report.token,
  });
  expect(resolved.statusCode, resolved.body).toBe(204);
  expect((await workspace(other)).ruleFolders).toEqual({ A: remote.id });
}, 40_000);

it.each([
  "without rename",
  "after another Folder rename",
  "after a co-editor rename",
] as const)(
  "rebases a layout-only Rule placement into a moved Folder %s",
  async (scenario) => {
    const owner = await session(randomUUID());
    const peerId = randomUUID();
    const peer = await session(peerId);
    expect(
      (await request(owner, "/api/instance/approval", { level: "none" }, "PUT"))
        .statusCode,
    ).toBe(204);
    for (const id of ["A", "B", "X"])
      await edit(owner, id, id, "create", { enabled: false }, false);
    const created = await action(owner, {
      action: "create",
      name: "Moving",
      before: { kind: "rule", id: "A" },
    });
    const folder = created.folders?.[0];
    assert(folder);
    const extra =
      scenario !== "without rename"
        ? (
            await action(owner, { action: "create", name: "Secondary" })
          ).folders?.find(({ name }) => name === "Secondary")
        : undefined;
    const publish = async (state: RuleWorkspace) => {
      await readyPreview(owner);
      const response = await post(app, owner, commitRequest(state));
      expect(response.statusCode, response.body).toBe(201);
    };
    await publish(
      await action(owner, { action: "place", ids: ["A"], folderId: folder.id }),
    );
    const parked = await action(peer, {
      action: "place",
      ids: ["B"],
      folderId: folder.id,
    });
    expect(parked.rules.map(({ id }) => id)).toEqual(["A", "B", "X"]);
    expect(parked.ruleFolders).toEqual({ A: folder.id, B: folder.id });
    const set = parked.changeSet?.id;
    assert(set);
    if (scenario === "after another Folder rename") {
      assert(extra);
      await action(peer, {
        action: "rename",
        id: extra.id,
        name: "Peer rename",
      });
    }
    if (scenario === "after a co-editor rename") {
      await sql`update instance_commit_policy set sharing_enabled=true`.execute(
        db,
      );
      const coEditorId = randomUUID(),
        coEditor = await session(coEditorId);
      const manage = async (cookies: Cookies, suffix: string) => {
        const list = await request(cookies, "/api/change-sets");
        expect(list.statusCode).toBe(200);
        const result = await request(
          cookies,
          "/api/change-sets/" + set + suffix,
          { token: list.json<{ token: string }>().token },
          "PUT",
        );
        expect(result.statusCode, result.body).toBe(204);
      };
      await manage(peer, "/co-editors/" + coEditorId);
      await manage(coEditor, "/current");
      await action(coEditor, {
        action: "rename",
        id: folder.id,
        name: "Co-editor rename",
      });
    }
    const placer = async () =>
      (
        await db
          .selectFrom("rule_operation")
          .select("author_id")
          .where("set_id", "=", set)
          .where("rule_id", "=", "B")
          .where("verb", "=", "move")
          .executeTakeFirst()
      )?.author_id;
    expect(await placer()).toBeUndefined();
    await publish(await action(owner, { action: "move", id: folder.id }));
    let rebased = await workspace(peer);
    expect(rebased.ruleFolders).toEqual({ A: folder.id, B: folder.id });
    expect(rebased.rules.map(({ id }) => id)).toEqual(["X", "A", "B"]);
    expect(await placer()).toBe(peerId);
    const path = "/api/change-sets/current/conflicts";
    const response = await request(peer, path);
    expect(response.statusCode).toBe(200);
    const report = response.json<{
      token: string;
      revision: number;
      conflicts: { id: string; kind: string; ours: unknown; theirs: unknown }[];
    }>();
    if (scenario === "after a co-editor rename") {
      expect(report.conflicts).toMatchObject([
        {
          kind: "folder",
          ours: { name: "Co-editor rename" },
          theirs: { name: "Moving", moved: true },
        },
      ]);
      const conflict = report.conflicts[0];
      assert(conflict);
      const resolved = await request(peer, path + "/" + conflict.id, {
        choice: "theirs",
        revision: report.revision,
        token: report.token,
      });
      expect(resolved.statusCode, resolved.body).toBe(204);
      expect((await request(peer, path)).json()).toMatchObject({
        conflicts: [],
      });
      assert(extra);
      await publish(
        await action(owner, {
          action: "rename",
          id: extra.id,
          name: "Owner rename",
        }),
      );
      rebased = await workspace(peer);
      expect(rebased.changeSet?.baseVersion).toBe(3);
      expect(rebased.rules.map(({ id }) => id)).toEqual(["X", "A", "B"]);
      expect(rebased.ruleFolders).toEqual({ A: folder.id, B: folder.id });
      expect(await placer()).toBe(peerId);
    } else {
      expect(report.conflicts).toEqual([]);
    }
    await readyPreview(peer);
    const result = await post(app, peer, commitRequest(rebased));
    expect(result.statusCode, result.body).toBe(201);
    const version = await db
      .selectFrom("rule_base_version")
      .select("number")
      .orderBy("number", "desc")
      .executeTakeFirstOrThrow();
    expect(version.number).toBe(
      scenario === "after a co-editor rename" ? 4 : 3,
    );
    const persisted = await workspace(peer);
    expect(persisted.rules.map(({ id }) => id)).toEqual(["X", "A", "B"]);
    expect(persisted.ruleFolders).toEqual({ A: folder.id, B: folder.id });
  },
  30_000,
);

it.each(["a clean Rebase", "a resolved Folder conflict"] as const)(
  "keeps the Approval of a co-editor with only Folder edits after %s",
  async (scenario) => {
    const owner = await session(randomUUID());
    const author = await session(randomUUID());
    const coEditorId = randomUUID(),
      coEditor = await session(coEditorId, false);
    await grant(owner, coEditorId, "environment:" + envId, "approver");
    await sql`update instance_commit_policy set sharing_enabled=true`.execute(
      db,
    );
    const publish = async (cookies: Cookies, state: RuleWorkspace) => {
      await readyPreview(cookies);
      return post(app, cookies, commitRequest(state));
    };
    const created = await action(owner, { action: "create", name: "Shared" });
    const folder = created.folders?.[0];
    assert(folder);
    expect((await publish(owner, created)).statusCode).toBe(201);

    await edit(author, "reviewed", "Reviewed", "create", {}, false);
    const set = commitRequest(await workspace(author)).setId;
    const path = "/api/change-sets/" + set;
    const manage = async (cookies: Cookies, suffix: string, body = {}) => {
      const { token } = (await request(cookies, "/api/change-sets")).json<{
        token: string;
      }>();
      const result = await request(
        cookies,
        path + suffix,
        { token, ...body },
        "PUT",
      );
      expect(result.statusCode, result.body).toBe(204);
    };
    await manage(author, "/details", { description: "Reviewed", ticket: "" });
    await manage(author, "/co-editors/" + coEditorId);
    await manage(coEditor, "/current");
    await action(coEditor, { action: "rename", id: folder.id, name: "Tidy" });
    await readyPreview(author);
    const { revision } = commitRequest(await workspace(author));
    const submitted = await request(author, path + "/decision", {
      revision,
      decision: "submit",
    });
    expect(submitted.statusCode, submitted.body).toBe(204);
    const approved = await request(coEditor, path + "/decision", {
      revision,
      decision: "approve",
      approvalKey: await approvalKey(coEditor, path, revision),
    });
    expect(approved.statusCode, approved.body).toBe(204);

    const other = await publish(
      owner,
      await action(
        owner,
        scenario === "a clean Rebase"
          ? { action: "create", name: "Unrelated" }
          : { action: "rename", id: folder.id, name: "Published" },
      ),
    );
    expect(other.statusCode, other.body).toBe(201);
    const conflicts = "/api/change-sets/current/conflicts";
    const report = (await request(coEditor, conflicts)).json<{
      token: string;
      revision: number;
      conflicts: { id: string }[];
    }>();
    expect(report.conflicts).toHaveLength(
      scenario === "a clean Rebase" ? 0 : 1,
    );
    for (const { id } of report.conflicts) {
      const resolved = await request(coEditor, conflicts + "/" + id, {
        choice: "ours",
        revision: report.revision,
        token: report.token,
      });
      expect(resolved.statusCode, resolved.body).toBe(204);
    }
    // Authorship would also widen the co-editor's Preview beyond their Scopes.
    expect(await isChangeSetAuthor(db, set, coEditorId)).toBe(false);
    const committed = await publish(author, await workspace(author));
    expect(committed.statusCode, committed.body).toBe(201);
  },
  40_000,
);

it.each(["remove", "create"])(
  "keeps a new Rule at the top of its Folder on Rebase when the draft %ss a Folder above",
  async (change) => {
    const owner = await session(randomUUID());
    const other = await session(randomUUID());
    const publish = async (cookies: Cookies) => {
      await readyPreview(cookies);
      const result = await post(
        app,
        cookies,
        commitRequest(await workspace(cookies)),
      );
      expect(result.statusCode, result.body).toBe(201);
    };
    expect(
      (await request(owner, "/api/instance/approval", { level: "none" }, "PUT"))
        .statusCode,
    ).toBe(204);
    for (const id of ["A", "B", "C", "X"])
      await edit(owner, id, id, "create", { enabled: false }, false);
    const folderBefore = async (name: string, id: string) => {
      const { folders } = await action(owner, {
        action: "create",
        name,
        before: { kind: "rule", id },
      });
      const folder = folders?.find((row) => row.name === name);
      assert(folder);
      return folder.id;
    };
    const kept = await folderBefore("Kept", "C");
    await action(owner, { action: "place", ids: ["C"], folderId: kept });
    const above =
      change === "remove" ? await folderBefore("Above", "A") : undefined;
    await publish(owner);

    if (above) await action(owner, { action: "remove", id: above });
    else await folderBefore("Above", "A");
    await edit(owner, "N", "N", "create", { enabled: false }, false);
    await action(owner, {
      action: "place",
      ids: ["N"],
      folderId: kept,
      before: { kind: "rule", id: "C" },
    });
    const draft = await workspace(owner);
    expect(draft.rules.map((rule) => rule.id)).toEqual([
      "A",
      "B",
      "N",
      "C",
      "X",
    ]);
    await edit(other, "X", "Unrelated", "edit", { enabled: false }, false);
    await publish(other);
    const rebased = await workspace(owner);
    expect(rebased.rules.map((rule) => rule.id)).toEqual(
      draft.rules.map((rule) => rule.id),
    );
    expect(rebased.folders).toEqual(draft.folders);
    expect(rebased.ruleFolders).toEqual(draft.ruleFolders);
  },
  35_000,
);
