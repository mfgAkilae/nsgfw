import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { assert, expect, it } from "vitest";
import { anyAddress, anyService, type Rule, type RuleHit } from "@nsgfw/model";
import { withFixturePublicationLock } from "../../../e2e/fixture-publication.js";
import {
  mergeWrittenRules,
  type RuleWorkspace,
  type WrittenRules,
} from "../../web/src/rule-api.js";
import {
  app,
  db,
  envId,
  origin,
  restartServer,
  session,
  workspace,
  zone,
  type Cookies,
} from "./publication-fixture.js";

function rule(id: string, fields: Partial<Rule> = {}): Rule {
  return {
    id,
    name: id,
    action: "deny",
    source: [zone.id],
    destination: [anyAddress.id],
    service: [anyService.id],
    owner: { kind: "group", id: "net" },
    enabled: true,
    ticketReference: "",
    comment: "",
    ...fields,
  };
}
function put(
  cookies: Cookies,
  token: string,
  value: Rule,
  verb: "create" | "edit",
  extra: { after?: string; prefer?: string } = {},
) {
  return app.inject({
    url: "/api/rules/" + value.id,
    method: "PUT",
    cookies,
    headers: { origin, ...(extra.prefer && { prefer: extra.prefer }) },
    payload: {
      verb,
      token,
      rule: value,
      ...(extra.after && { after: extra.after }),
    },
  });
}
async function folderAction(cookies: Cookies, payload: object) {
  const response = await app.inject({
    url: "/api/folders/actions",
    method: "POST",
    cookies,
    headers: { origin },
    payload: { ...payload, token: (await workspace(cookies)).token },
  });
  expect(response.statusCode, response.body).toBe(200);
  return response.json<RuleWorkspace>();
}

it("answers an instance Editor's Rule PUT with the written rows on request, which merge into the same workspace a new read returns", async () => {
  const editor = await session(randomUUID());
  let state = await workspace(editor);
  for (const id of ["a", "c"]) {
    const response = await put(editor, state.token, rule(id), "create");
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["preference-applied"]).toBeUndefined();
    state = response.json<RuleWorkspace>();
    expect(state.zoneNames).toContainEqual({ id: zone.id, name: zone.name });
  }
  const folder = (await folderAction(editor, { action: "create", name: "Web" }))
    .folders?.[0];
  assert(folder);
  await folderAction(editor, {
    action: "place",
    ids: ["a"],
    folderId: folder.id,
  });
  state = await workspace(editor);

  const created = await put(editor, state.token, rule("b"), "create", {
    after: "a",
    prefer: "respond-async, return=minimal",
  });
  expect(created.statusCode, created.body).toBe(200);
  expect(created.headers["preference-applied"]).toBe("return=minimal");
  const written = created.json<WrittenRules>();
  for (const key of ["zones", "zoneNames", "objects", "ruleHits"])
    expect(written).not.toHaveProperty(key);
  let fresh = await workspace(editor);
  expect(written.rules).toEqual(fresh.rules.filter(({ id }) => id === "b"));
  expect(written.ruleFolders).toEqual({ b: folder.id });
  expect(written.totalRules).toBe(state.totalRules + 1);
  expect([...(written.changeSet?.changedRuleIds ?? [])].sort()).toEqual([
    "a",
    "b",
    "c",
  ]);
  expect(written.ruleNumbers).toEqual({ b: fresh.ruleNumbers.b });
  expect(written.token).toBe(fresh.token);
  expect(written.token).not.toBe(state.token);
  expect(mergeWrittenRules(state, written)).toEqual(fresh);

  state = fresh;
  const [first] = state.rules;
  assert(first);
  const inserted = await put(editor, state.token, rule("x"), "create", {
    after: first.id,
    prefer: "return=minimal",
  });
  expect(inserted.statusCode, inserted.body).toBe(200);
  fresh = await workspace(editor);
  expect(fresh.ruleNumbers.x).toBe(2);
  for (const { id } of state.rules)
    expect(fresh.ruleNumbers[id], id).toBe(
      (state.ruleNumbers[id] ?? 0) + (id === first.id ? 0 : 1),
    );
  expect(mergeWrittenRules(state, inserted.json<WrittenRules>())).toEqual(
    fresh,
  );

  state = fresh;
  const edited = await put(
    editor,
    state.token,
    rule("b", { name: "Renamed", enabled: false }),
    "edit",
    { prefer: "return=minimal" },
  );
  expect(edited.statusCode, edited.body).toBe(200);
  fresh = await workspace(editor);
  expect(mergeWrittenRules(state, edited.json<WrittenRules>())).toEqual(fresh);

  state = fresh;
  const unchanged = await put(
    editor,
    state.token,
    rule("b", { name: "Renamed", enabled: false }),
    "edit",
    { prefer: "return=minimal" },
  );
  expect(unchanged.json<WrittenRules>()).toMatchObject({
    rules: [],
    ruleNumbers: {},
    token: state.token,
  });
  expect(mergeWrittenRules(state, unchanged.json<WrittenRules>())).toEqual(
    state,
  );

  const stale = await put(
    editor,
    "stale",
    rule("b", { name: "Stale" }),
    "edit",
    { prefer: "return=minimal" },
  );
  expect(stale.statusCode).toBe(409);
  expect(stale.headers["preference-applied"]).toBeUndefined();
  const invalid = await put(
    editor,
    state.token,
    rule("b", { source: [] }),
    "edit",
    { prefer: "return=minimal" },
  );
  expect(invalid.statusCode).toBe(422);
  expect(invalid.headers["preference-applied"]).toBeUndefined();
  expect(invalid.json()).toHaveProperty("errors");
  expect((await workspace(editor)).token).toBe(state.token);
}, 30000);

it("keeps the full workspace for a scoped Editor that asks for the written rows", async () => {
  const owner = await session(randomUUID());
  const editorId = randomUUID();
  const editor = await session(editorId, false);
  const granted = await app.inject({
    url: "/api/access/assignments",
    method: "PUT",
    cookies: owner,
    headers: { origin },
    payload: {
      scope: "zone:" + zone.id,
      principalId: editorId,
      kind: "user",
      role: "editor",
    },
  });
  expect(granted.statusCode, granted.body).toBe(204);
  const state = await workspace(editor);
  expect(state.scoped).toBe(true);
  const response = await put(editor, state.token, rule("scoped"), "create", {
    prefer: "return=minimal",
  });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.headers["preference-applied"]).toBeUndefined();
  const full = response.json<RuleWorkspace>();
  expect(full.zoneNames).toContainEqual({ id: zone.id, name: zone.name });
  expect(full.rules.map((r) => r.id)).toContain("scoped");
}, 30000);

it("answers with the full workspace once an Editor's Instance scope is narrowed to a Zone during the session", async () => {
  const owner = await session(randomUUID());
  const editorId = randomUUID();
  const editor = await session(editorId, false);
  const assign = async (method: "PUT" | "DELETE", scope: string) => {
    const response = await app.inject({
      url: "/api/access/assignments",
      method,
      cookies: owner,
      headers: { origin },
      payload: {
        scope,
        principalId: editorId,
        kind: "user",
        ...(method === "PUT" && { role: "editor" }),
      },
    });
    expect(response.statusCode, response.body).toBe(204);
  };
  await assign("PUT", "instance");
  const state = await workspace(editor);
  expect(state.scoped).toBe(false);
  await assign("PUT", "zone:" + zone.id);
  await assign("DELETE", "instance");
  const response = await put(editor, state.token, rule("narrowed"), "create", {
    prefer: "return=minimal",
  });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.headers["preference-applied"]).toBeUndefined();
  const full = response.json<RuleWorkspace>();
  expect(full.scoped).toBe(true);
  expect(full.zoneNames).toContainEqual({ id: zone.id, name: zone.name });
  expect(full.rules.map((r) => r.id)).toContain("narrowed");
}, 30000);

it("merges a Rule created without a position among existing Folders into the workspace a new read returns", async () => {
  const editor = await session(randomUUID());
  let state = await workspace(editor);
  for (const id of ["a", "b"]) {
    const response = await put(editor, state.token, rule(id), "create");
    expect(response.statusCode, response.body).toBe(200);
    state = response.json<RuleWorkspace>();
  }
  const folder = (await folderAction(editor, { action: "create", name: "Web" }))
    .folders?.[0];
  assert(folder);
  await folderAction(editor, {
    action: "place",
    ids: ["b"],
    folderId: folder.id,
  });
  state = await workspace(editor);
  expect(state.ruleFolders).toEqual({ b: folder.id });
  const created = await put(editor, state.token, rule("z"), "create", {
    prefer: "return=minimal",
  });
  expect(created.statusCode, created.body).toBe(200);
  expect(created.headers["preference-applied"]).toBe("return=minimal");
  const fresh = await workspace(editor);
  expect(fresh.rules.map((r) => r.id)).toContain("z");
  expect(mergeWrittenRules(state, created.json<WrittenRules>())).toEqual(fresh);
}, 30000);

it("keeps Rule hits of committed Rules when merging written rows, as a new read does", async () => {
  await restartServer("app", { flowIdentity: "tool" });
  const hit: RuleHit = {
    count: 7,
    oldest: "2026-11-01T00:00:00.000Z",
    newest: "2026-11-29T00:00:00.000Z",
    checkedAt: "2026-11-30T00:00:00.000Z",
  };
  await withFixturePublicationLock(db, (trx) =>
    trx
      .insertInto("rule_base_value")
      .values([
        {
          id: "measured",
          kind: "rule",
          first_version: 0,
          end_version: null,
          value: JSON.stringify(rule("measured")),
        },
        {
          id: "measured",
          kind: "placement",
          first_version: 0,
          end_version: null,
          value: JSON.stringify({ position: 0 }),
        },
      ])
      .execute(),
  );
  await sql`insert into environment_rule_hits
    (environment_id,identity,window_days,next_read_at,result)
    values (${envId},'tool',30,clock_timestamp()+interval '1 hour',
      ${JSON.stringify([{ zone, rules: [["measured", hit]] }])}::jsonb)`.execute(
    db,
  );
  const editor = await session(randomUUID());
  let state = await workspace(editor);
  expect(state.ruleHits).toEqual({ measured: hit });
  const edited = await put(
    editor,
    state.token,
    rule("measured", { name: "Measured, renamed" }),
    "edit",
    { prefer: "return=minimal" },
  );
  expect(edited.statusCode, edited.body).toBe(200);
  expect(edited.headers["preference-applied"]).toBe("return=minimal");
  let fresh = await workspace(editor);
  expect(fresh.ruleHits).toEqual({ measured: hit });
  expect(mergeWrittenRules(state, edited.json<WrittenRules>())).toEqual(fresh);
  state = fresh;
  const created = await put(editor, state.token, rule("unmeasured"), "create", {
    after: "measured",
    prefer: "return=minimal",
  });
  expect(created.statusCode, created.body).toBe(200);
  fresh = await workspace(editor);
  expect(fresh.ruleHits).toEqual({ measured: hit, unmeasured: null });
  expect(mergeWrittenRules(state, created.json<WrittenRules>())).toEqual(fresh);
}, 30000);
