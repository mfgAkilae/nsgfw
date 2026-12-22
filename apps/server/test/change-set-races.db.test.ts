import { expect, it } from "vitest";
import { sql } from "kysely";
import { anyAddress, anyService, type Rule } from "@nsgfw/model";
import type { RuleWorkspace } from "../../web/src/rule-api.js";
import {
  app,
  replica,
  db,
  origin,
  zone,
  session,
  post,
  type Cookies,
} from "./publication-fixture.js";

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
async function workspace(cookies: Cookies, server = app) {
  return (
    await server.inject({ url: "/api/rule-base", cookies })
  ).json<RuleWorkspace>();
}
async function putRule(
  cookies: Cookies,
  r: Rule,
  verb: "create" | "edit",
  server = app,
  token?: string,
) {
  return server.inject({
    url: "/api/rules/" + r.id,
    cookies,
    method: "PUT",
    headers: { origin },
    payload: {
      verb,
      rule: r,
      token: token ?? (await workspace(cookies, server)).token,
    },
  });
}
async function rule(cookies: Cookies, r: Rule, verb: "create" | "edit") {
  const response = await putRule(cookies, r, verb);
  expect(response.statusCode, response.body).toBe(200);
}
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
  return { revision, token, setId, description: "Race publication" };
}
async function commit(cookies: Cookies) {
  const request = await ready(cookies);
  const response = await post(replica, cookies, request);
  expect(response.statusCode, response.body).toBe(201);
  return response.json<{ number: number }>().number;
}
async function publishedRules(version: number) {
  return (
    await sql<{ id: string; value: Rule }>`select id,value from rule_base_value
      where kind='rule' and first_version<=${version} and (end_version is null or end_version>${version})
      order by id`.execute(db)
  ).rows;
}
async function setState(setId: string) {
  return (
    await sql<{
      discarded: boolean;
      committed: number | null;
    }>`select s.discarded,(select number from version_commit c where c.set_id=s.id) as committed
      from change_set s where s.id=${setId}`.execute(db)
  ).rows[0];
}

it("never both commits and discards a Change set when Discard races with Commit", async () => {
  const a = await session("alpha");
  await policy(a);
  for (let round = 0; round < 4; round++) {
    await rule(a, baseRule("r" + String(round)), "create");
    const request = await ready(a);
    const ws = await workspace(a);
    const [committed, discarded] = await Promise.all([
      post(replica, a, request),
      app.inject({
        method: "DELETE",
        url: "/api/change-sets/current",
        cookies: a,
        headers: { origin },
        payload: { token: ws.token },
      }),
    ]);
    const state = await setState(request.setId);
    expect(
      { commit: committed.statusCode, discard: discarded.statusCode, state },
      committed.body,
    ).not.toMatchObject({
      commit: 201,
      discard: 204,
    });
    expect(state?.discarded && state.committed !== null).toBe(false);
  }
}, 60000);

it("never publishes an unreviewed edit nor loses an accepted edit when an edit races with Commit", async () => {
  const a = await session("alpha");
  await policy(a);
  const first = baseRule("first");
  await rule(a, first, "create");
  for (let round = 0; round < 4; round++) {
    const request = await ready(a);
    const ws = await workspace(a);
    const late = { ...first, comment: "late " + String(round) };
    const [committed, edited] = await Promise.all([
      post(replica, a, request),
      putRule(a, late, "edit", app, ws.token),
    ]);
    if (committed.statusCode === 201) {
      const number = committed.json<{ number: number }>().number;
      const published = await publishedRules(number);
      // The reviewed revision did not contain the late comment.
      expect(published.find((r) => r.id === first.id)?.value.comment).not.toBe(
        late.comment,
      );
    }
    if (edited.statusCode === 200) {
      // An accepted edit must exist either in a published Version or in an open draft.
      const draft = await workspace(a);
      const head = (
        await sql<{
          n: number;
        }>`select max(number)::int as n from rule_base_version`.execute(db)
      ).rows[0]?.n;
      const inHead = (await publishedRules(head ?? 0)).some(
        (r) => r.value.comment === late.comment,
      );
      const inDraft = draft.rules.some((r) => r.comment === late.comment);
      expect(
        inHead || inDraft,
        JSON.stringify({ commit: committed.statusCode, round }),
      ).toBe(true);
    }
    // Make sure there is a draft for the next round.
    if (!(await workspace(a)).changeSet)
      await rule(a, { ...first, comment: "next " + String(round) }, "edit");
  }
}, 90000);

it("keeps Version numbers contiguous and each Version exactly its edits on top of the previous one", async () => {
  const people = await Promise.all([
    session("p0"),
    session("p1"),
    session("p2"),
  ]);
  const [p0] = people;
  await policy(p0);
  await Promise.all(
    people.map((p, i) => rule(p, baseRule("own" + String(i)), "create")),
  );
  const requests = await Promise.all(
    people.map(async (p) => ({ p, request: await ready(p) })),
  );
  const outcomes = await Promise.all(
    requests.map(({ p, request }, i) =>
      post(i % 2 ? app : replica, p, request),
    ),
  );
  expect(outcomes.filter((o) => o.statusCode === 201)).toHaveLength(1);
  for (const [i, p] of people.entries())
    if (outcomes[i]?.statusCode !== 201) await commit(p);
  const versions = (
    await sql<{
      number: number;
      set_id: string | null;
    }>`select v.number,c.set_id from rule_base_version v left join version_commit c on c.number=v.number order by v.number`.execute(
      db,
    )
  ).rows;
  expect(versions.map((v) => v.number)).toEqual([0, 1, 2, 3]);
  for (const v of versions.slice(1)) {
    const before = (await publishedRules(v.number - 1)).map((r) => r.id);
    const after = (await publishedRules(v.number)).map((r) => r.id);
    expect(after.length).toBe(before.length + 1);
    expect(after).toEqual(expect.arrayContaining(before));
  }
}, 90000);

it("records a conflict for the second Change set when two Commits edit the same Rule at once", async () => {
  const a = await session("alpha"),
    b = await session("beta");
  await policy(a);
  const shared = baseRule("shared");
  await rule(a, shared, "create");
  await commit(a);
  await rule(a, { ...shared, comment: "from alpha" }, "edit");
  await rule(b, { ...shared, comment: "from beta" }, "edit");
  const [ra, rb] = await Promise.all([ready(a), ready(b)]);
  const outcomes = await Promise.all([post(app, a, ra), post(replica, b, rb)]);
  expect(outcomes.map((o) => o.statusCode).sort()).toEqual([201, 409]);
  const loser = outcomes[0].statusCode === 201 ? b : a;
  const report = (
    await app.inject({
      url: "/api/change-sets/current/conflicts",
      cookies: loser,
    })
  ).json<{ conflicts: { kind: string; entity_id: string }[] }>();
  expect(report.conflicts).toMatchObject([
    { kind: "rule", entity_id: "shared" },
  ]);
  const retry = await ready(loser);
  expect((await post(app, loser, retry)).json()).toEqual({
    reason: "unresolvedConflicts",
  });
}, 60000);

async function folderAction(cookies: Cookies, edit: object) {
  const { token } = await workspace(cookies);
  const response = await app.inject({
    method: "POST",
    url: "/api/folders/actions",
    cookies,
    headers: { origin },
    payload: { ...edit, token },
  });
  expect(response.statusCode, response.body).toBe(200);
  return response.json<RuleWorkspace>();
}
async function ruleAction(cookies: Cookies, edit: object) {
  const { token } = await workspace(cookies);
  const response = await app.inject({
    method: "POST",
    url: "/api/rules/actions",
    cookies,
    headers: { origin },
    payload: { ...edit, token },
  });
  expect(response.statusCode, response.body).toBe(200);
  return response.json<RuleWorkspace>();
}

it("conflicts when a Rule moved into one Folder meets a concurrent placement into another Folder", async () => {
  const owner = await session("owner"),
    other = await session("other");
  await policy(owner);
  for (const id of ["A", "B", "R"])
    await rule(owner, { ...baseRule(id), enabled: false }, "create");
  await folderAction(owner, { action: "create", name: "One" });
  const created = await folderAction(owner, { action: "create", name: "Two" });
  const one = created.folders?.find((f) => f.name === "One");
  const two = created.folders?.find((f) => f.name === "Two");
  if (!one || !two) throw new Error("Missing Folders");
  await folderAction(owner, { action: "place", ids: ["A"], folderId: one.id });
  await folderAction(owner, { action: "place", ids: ["B"], folderId: two.id });
  await commit(owner);
  // The other Author moves R right after A, which puts it into Folder One.
  const moved = await ruleAction(other, {
    verb: "move",
    ids: ["R"],
    target: "A",
    side: "after",
  });
  expect(moved.ruleFolders).toMatchObject({ R: one.id });
  // Meanwhile the owner places R into Folder Two and commits.
  const placed = await folderAction(owner, {
    action: "place",
    ids: ["R"],
    folderId: two.id,
  });
  expect(placed.ruleFolders).toMatchObject({ R: two.id });
  await commit(owner);
  const report = (
    await app.inject({
      url: "/api/change-sets/current/conflicts",
      cookies: other,
    })
  ).json<{ conflicts: { kind: string; entity_id: string; peer: string }[] }>();
  const after = await workspace(other);
  // ADR 0021: the Folder of a Rule conflicts with another change to the
  // same Rule's Folder; resolving it automatically is rejected.
  expect(
    report.conflicts,
    "draft Folder of R after Rebase: " +
      JSON.stringify({ R: after.ruleFolders?.R, one: one.id, two: two.id }),
  ).toMatchObject([{ kind: "folder", peer: "R" }]);
}, 60000);

it("conflicts when a Rule placed into one Folder meets a concurrent move into another Folder (mirror)", async () => {
  const owner = await session("owner"),
    other = await session("other");
  await policy(owner);
  for (const id of ["A", "B", "R"])
    await rule(owner, { ...baseRule(id), enabled: false }, "create");
  await folderAction(owner, { action: "create", name: "One" });
  const created = await folderAction(owner, { action: "create", name: "Two" });
  const one = created.folders?.find((f) => f.name === "One");
  const two = created.folders?.find((f) => f.name === "Two");
  if (!one || !two) throw new Error("Missing Folders");
  await folderAction(owner, { action: "place", ids: ["A"], folderId: one.id });
  await folderAction(owner, { action: "place", ids: ["B"], folderId: two.id });
  await commit(owner);
  await folderAction(other, { action: "place", ids: ["R"], folderId: two.id });
  await ruleAction(owner, {
    verb: "move",
    ids: ["R"],
    target: "A",
    side: "after",
  });
  await commit(owner);
  const report = (
    await app.inject({
      url: "/api/change-sets/current/conflicts",
      cookies: other,
    })
  ).json<{ conflicts: { kind: string; entity_id: string; peer: string }[] }>();
  expect(report.conflicts).toMatchObject([{ kind: "folder", peer: "R" }]);
}, 60000);

it("conflicts when two concurrent Rule moves put the same Rule into different Folders", async () => {
  const owner = await session("owner"),
    other = await session("other");
  await policy(owner);
  for (const id of ["A", "B", "R"])
    await rule(owner, { ...baseRule(id), enabled: false }, "create");
  await folderAction(owner, { action: "create", name: "One" });
  const created = await folderAction(owner, { action: "create", name: "Two" });
  const one = created.folders?.find((f) => f.name === "One");
  const two = created.folders?.find((f) => f.name === "Two");
  if (!one || !two) throw new Error("Missing Folders");
  await folderAction(owner, { action: "place", ids: ["A"], folderId: one.id });
  await folderAction(owner, { action: "place", ids: ["B"], folderId: two.id });
  await commit(owner);
  const moved = await ruleAction(other, {
    verb: "move",
    ids: ["R"],
    target: "A",
    side: "after",
  });
  expect(moved.ruleFolders).toMatchObject({ R: one.id });
  const theirs = await ruleAction(owner, {
    verb: "move",
    ids: ["R"],
    target: "B",
    side: "after",
  });
  expect(theirs.ruleFolders).toMatchObject({ R: two.id });
  await commit(owner);
  const report = (
    await app.inject({
      url: "/api/change-sets/current/conflicts",
      cookies: other,
    })
  ).json<{ conflicts: { kind: string; entity_id: string; peer: string }[] }>();
  expect(report.conflicts).toMatchObject([{ kind: "folder", peer: "R" }]);
}, 60000);

it("conflicts when a Rule moved out of its Folder meets a concurrent placement into another Folder", async () => {
  const owner = await session("owner"),
    other = await session("other");
  await policy(owner);
  for (const id of ["A", "B", "C", "R"])
    await rule(owner, { ...baseRule(id), enabled: false }, "create");
  await folderAction(owner, { action: "create", name: "One" });
  const created = await folderAction(owner, { action: "create", name: "Two" });
  const one = created.folders?.find((f) => f.name === "One");
  const two = created.folders?.find((f) => f.name === "Two");
  if (!one || !two) throw new Error("Missing Folders");
  await folderAction(owner, {
    action: "place",
    ids: ["A", "R"],
    folderId: one.id,
  });
  await folderAction(owner, { action: "place", ids: ["B"], folderId: two.id });
  await commit(owner);
  // The other Author moves R next to C, outside every Folder.
  const moved = await ruleAction(other, {
    verb: "move",
    ids: ["R"],
    target: "C",
    side: "after",
  });
  expect(moved.ruleFolders?.R).toBeUndefined();
  const placed = await folderAction(owner, {
    action: "place",
    ids: ["R"],
    folderId: two.id,
  });
  expect(placed.ruleFolders).toMatchObject({ R: two.id });
  await commit(owner);
  const report = (
    await app.inject({
      url: "/api/change-sets/current/conflicts",
      cookies: other,
    })
  ).json<{ conflicts: { kind: string; entity_id: string; peer: string }[] }>();
  expect(report.conflicts).toMatchObject([{ kind: "folder", peer: "R" }]);
}, 60000);

const folderOrder = ({ rules, ruleFolders }: RuleWorkspace) =>
  rules.map(({ id }) => (ruleFolders?.[id] ? id + "@" + ruleFolders[id] : id));

it.each([
  { verb: "create", choice: "below", expected: ["A@F", "M", "P", "R"] },
  { verb: "move", choice: "below", expected: ["A@F", "M", "P", "R"] },
  { verb: "move", choice: "above", expected: ["A@F", "R@F", "M", "P"] },
] as const)(
  "resolves the position of a Rule that the draft put into a Folder by $verb: $choice",
  async ({ verb, choice, expected }) => {
    const owner = await session("owner"),
      other = await session("other");
    await policy(owner);
    await rule(owner, baseRule("P", "deny"), "create");
    for (const id of verb === "create" ? ["A", "M"] : ["A", "M", "R"])
      await rule(owner, baseRule(id), "create");
    const created = await folderAction(owner, {
      action: "create",
      name: "F",
      before: { kind: "rule", id: "A" },
    });
    const folderId = created.folders?.[0]?.id;
    if (!folderId) throw new Error("Missing Folder");
    await folderAction(owner, { action: "place", ids: ["A"], folderId });
    await commit(owner);
    if (verb === "create") {
      const response = await app.inject({
        url: "/api/rules/R",
        cookies: other,
        method: "PUT",
        headers: { origin },
        payload: {
          verb,
          rule: baseRule("R"),
          after: "A",
          token: (await workspace(other)).token,
        },
      });
      expect(response.statusCode, response.body).toBe(200);
    } else
      await ruleAction(other, { verb, ids: ["R"], target: "A", side: "after" });
    await ruleAction(owner, {
      verb: "move",
      ids: ["P"],
      target: "M",
      side: "after",
    });
    await commit(owner);
    const path = "/api/change-sets/current/conflicts";
    const report = (await app.inject({ url: path, cookies: other })).json<{
      token: string;
      revision: number;
      conflicts: { id: string }[];
    }>();
    expect(report.conflicts).toMatchObject([
      { kind: "position", entity_id: "R", peer: "P" },
    ]);
    const resolved = await app.inject({
      url: path + "/" + String(report.conflicts[0]?.id),
      cookies: other,
      method: "POST",
      headers: { origin },
      payload: { choice, revision: report.revision, token: report.token },
    });
    expect(resolved.statusCode, resolved.body).toBe(204);
    const want = expected.map((id) => id.replace("@F", "@" + folderId));
    expect(folderOrder(await workspace(other))).toEqual(want);
    await commit(other);
    expect(folderOrder(await workspace(owner))).toEqual(want);
  },
  60_000,
);

it.each([
  { draft: "reorders the Rule in its Folder", choice: "ours" },
  { draft: "reorders the Rule in its Folder", choice: "theirs" },
  { draft: "moves the Folder", choice: "ours" },
  { draft: "moves the Folder", choice: "theirs" },
  { draft: "reorders a Rule without a Folder", choice: "theirs" },
] as const)(
  "conflicts when a draft that $draft meets a placement into another Folder: $choice",
  async ({ draft, choice }) => {
    const owner = await session("owner"),
      other = await session("other");
    await policy(owner);
    for (const id of ["A", "B", "C", "X", "Y"])
      await rule(owner, baseRule(id), "create");
    await folderAction(owner, {
      action: "create",
      name: "F",
      before: { kind: "rule", id: "A" },
    });
    const { folders } = await folderAction(owner, {
      action: "create",
      name: "G",
      before: { kind: "rule", id: "C" },
    });
    const [f, g] = ["F", "G"].map(
      (name) => folders?.find((folder) => folder.name === name)?.id,
    );
    if (!f || !g) throw new Error("Missing Folders");
    await folderAction(owner, {
      action: "place",
      ids: ["A", "B"],
      folderId: f,
    });
    await folderAction(owner, { action: "place", ids: ["C"], folderId: g });
    await commit(owner);

    const loose = draft === "reorders a Rule without a Folder";
    const moved = loose ? "Y" : "B";
    if (draft === "moves the Folder")
      await folderAction(other, { action: "move", id: f });
    else
      await ruleAction(other, {
        verb: "move",
        ids: [moved],
        target: loose ? "X" : "A",
        side: "before",
      });
    const own = folderOrder(await workspace(other));
    await folderAction(owner, { action: "place", ids: [moved], folderId: g });
    await commit(owner);

    // Keep the draft's side until the Author decides.
    expect(folderOrder(await workspace(other))).toEqual(own);
    const path = "/api/change-sets/current/conflicts";
    const report = (await app.inject({ url: path, cookies: other })).json<{
      token: string;
      revision: number;
      conflicts: { id: string }[];
    }>();
    expect(report.conflicts).toMatchObject([
      {
        kind: "folder",
        peer: moved,
        base: { id: loose ? "ungrouped" : f },
        ours: { id: loose ? "ungrouped" : f },
        theirs: { id: g },
      },
    ]);
    const resolved = await app.inject({
      url: path + "/" + String(report.conflicts[0]?.id),
      cookies: other,
      method: "POST",
      headers: { origin },
      payload: { choice, revision: report.revision, token: report.token },
    });
    expect(resolved.statusCode, resolved.body).toBe(204);
    await commit(other);
    const committed = await workspace(owner);
    if (choice === "ours") expect(folderOrder(committed)).toEqual(own);
    else expect(committed.ruleFolders).toMatchObject({ [moved]: g });
  },
  60_000,
);
