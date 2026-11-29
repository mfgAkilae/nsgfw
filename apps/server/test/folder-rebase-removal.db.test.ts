import { randomUUID } from "node:crypto";
import { assert, expect, it } from "vitest";
import type { RuleWorkspace } from "../../web/src/rule-api.js";
import {
  addSecondZone,
  app,
  edit,
  origin,
  post,
  readyPreview,
  session,
  zone,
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
function commitRequest(state: RuleWorkspace) {
  if (!state.changeSet) throw new Error("Missing Change set");
  return {
    token: state.token,
    setId: state.changeSet.id,
    revision: state.changeSet.revision,
    description: "Folder layout test",
  };
}

const cases = (["rename", "move"] as const).flatMap((verb) =>
  ([false, true] as const).flatMap((draftRemoves) =>
    (["ours", "theirs"] as const).map((choice) => ({
      verb,
      draftRemoves,
      choice,
    })),
  ),
);

it.each(cases)(
  "resolves $verb versus removal (draft removes $draftRemoves, take $choice)",
  async ({ verb, draftRemoves, choice }) => {
    const owner = await session(randomUUID());
    const other = await session(randomUUID());
    const publish = async (actor: Cookies, state: RuleWorkspace) => {
      await readyPreview(actor);
      const response = await post(app, actor, commitRequest(state));
      expect(response.statusCode, response.body).toBe(201);
    };
    expect(
      (await request(owner, "/api/instance/approval", { level: "none" }, "PUT"))
        .statusCode,
    ).toBe(204);
    for (const id of ["A", "B"])
      await edit(owner, id, id, "create", { enabled: false }, false);
    const initial = await action(owner, {
      action: "create",
      name: "First",
      before: { kind: "rule", id: "A" },
    });
    const folder = initial.folders?.[0];
    assert(folder);
    await publish(
      owner,
      await action(owner, { action: "place", ids: ["A"], folderId: folder.id }),
    );
    const change = {
      action: verb,
      id: folder.id,
      ...(verb === "rename" && { name: "Renamed" }),
    };
    const remove = { action: "remove", id: folder.id };
    await action(other, draftRemoves ? remove : change);
    await action(other, { action: "create", name: "Private" });
    await publish(owner, await action(owner, draftRemoves ? change : remove));

    const path = "/api/change-sets/current/conflicts";
    const report = async () =>
      (await request(other, path)).json<{
        token: string;
        revision: number;
        conflicts: { id: string; kind: string }[];
      }>();
    const before = await report();
    expect(before.conflicts).toMatchObject([
      {
        kind: "folder",
        ours: draftRemoves ? null : { id: folder.id },
        theirs: draftRemoves ? { id: folder.id } : null,
      },
    ]);
    await publish(
      owner,
      await action(owner, { action: "create", name: "Independent" }),
    );
    const current = await report();
    const conflict = current.conflicts[0];
    assert(conflict);
    expect(conflict.id).toBe(before.conflicts[0]?.id);
    const endpoint = path + "/" + conflict.id;
    const stale = await request(other, endpoint, {
      choice,
      token: before.token,
      revision: before.revision,
    });
    expect(stale.statusCode, stale.body).toBe(409);
    const selection = {
      choice,
      token: current.token,
      revision: current.revision,
    };
    const decision = await request(other, endpoint, selection);
    expect(decision.statusCode, decision.body).toBe(204);
    expect((await request(other, endpoint, selection)).statusCode).toBe(409);
    expect((await report()).conflicts).toEqual([]);

    const kept = (choice === "ours") !== draftRemoves;
    const state = await workspace(other);
    expect(state.folders?.find(({ id }) => id === folder.id)?.name).toBe(
      kept ? (verb === "rename" ? "Renamed" : "First") : undefined,
    );
    expect(state.ruleFolders).toEqual(kept ? { A: folder.id } : {});
    const order =
      verb === "move" && (kept || draftRemoves) ? ["B", "A"] : ["A", "B"];
    expect(state.rules.map(({ id }) => id)).toEqual(order);
    expect(state.folders?.map(({ name }) => name)).toEqual(
      expect.arrayContaining(["Private", "Independent"]),
    );
    await publish(other, state);
    const committed = await workspace(owner);
    expect(committed.ruleFolders).toEqual(state.ruleFolders);
    expect(committed.rules.map(({ id }) => id)).toEqual(order);
  },
  40_000,
);

it("rechecks current Scope before resolving an occupied Folder removal", async () => {
  await addSecondZone("remaining");
  const owner = await session(randomUUID());
  const editorId = randomUUID();
  const editor = await session(editorId, false);
  const grant = async (id: string, remove = false) => {
    const response = await request(
      owner,
      "/api/access/assignments",
      {
        scope: "zone:" + id,
        principalId: editorId,
        kind: "user",
        ...(!remove && { role: "editor" }),
      },
      remove ? "DELETE" : "PUT",
    );
    expect(response.statusCode, response.body).toBe(204);
  };
  const publish = async (actor: Cookies, state: RuleWorkspace) => {
    await readyPreview(actor);
    const response = await post(app, actor, commitRequest(state));
    expect(response.statusCode, response.body).toBe(201);
  };
  expect(
    (await request(owner, "/api/instance/approval", { level: "none" }, "PUT"))
      .statusCode,
  ).toBe(204);
  await grant(zone.id);
  await grant("remaining");
  await edit(
    owner,
    "A",
    "A",
    "create",
    { enabled: false, source: [zone.id], destination: [zone.id] },
    false,
  );
  const created = await action(owner, { action: "create", name: "Scoped" });
  const folder = created.folders?.[0];
  assert(folder);
  await publish(
    owner,
    await action(owner, { action: "place", ids: ["A"], folderId: folder.id }),
  );
  expect(
    (
      await request(
        owner,
        "/api/instance/approval",
        { level: "four-eyes" },
        "PUT",
      )
    ).statusCode,
  ).toBe(204);
  await action(editor, {
    action: "rename",
    id: folder.id,
    name: "Scoped rename",
  });
  await publish(
    owner,
    await action(owner, { action: "remove", id: folder.id }),
  );
  const path = "/api/change-sets/current/conflicts";
  const read = async () =>
    (await request(editor, path)).json<{
      token: string;
      revision: number;
      conflicts: { id: string }[];
    }>();
  const visible = await read();
  const conflict = visible.conflicts[0];
  assert(conflict);
  await grant(zone.id, true);
  expect((await read()).conflicts).toEqual([]);
  const choose = ({ token, revision }: { token: string; revision: number }) =>
    request(editor, path + "/" + conflict.id, {
      token,
      revision,
      choice: "ours",
    });
  expect((await choose(visible)).statusCode).toBe(404);
  await grant(zone.id);
  const resolved = await choose(await read());
  expect(resolved.statusCode, resolved.body).toBe(204);
  const draft = await workspace(editor);
  expect(draft.ruleFolders).toEqual({ A: folder.id });
  await publish(editor, draft);
}, 40_000);
