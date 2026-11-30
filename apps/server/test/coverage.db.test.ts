import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, it } from "vitest";
import { lockAccess } from "@nsgfw/db";
import type { PlacementInventory } from "@nsgfw/engine";
import type { Rule } from "@nsgfw/model";
import type { DraftPreview } from "@nsgfw/engine";
import type { RuleWorkspace } from "../../web/src/rule-api.js";
import {
  coverageSubscription,
  seedCoverage,
} from "../../../e2e/coverage-fixture.js";
import {
  app,
  replica,
  db,
  origin,
  zone,
  envId,
  tenantId,
  subscriptionId,
  session,
  post,
  readyPreview,
  checkPersistedPreview,
  type Cookies,
} from "./publication-fixture.js";

async function read(cookies: Cookies) {
  const response = await app.inject({ url: "/api/rule-base", cookies });
  expect(response.statusCode, response.body).toBe(200);
  return response.json<RuleWorkspace>();
}
function currentDraft(state: RuleWorkspace) {
  if (!state.changeSet) throw new Error("Expected an open Change set");
  return state.changeSet;
}
function ruleById(state: RuleWorkspace, id: string) {
  const rule = state.rules.find((r) => r.id === id);
  if (!rule) throw new Error("Expected Rule " + id);
  return rule;
}
async function grant(
  admin: Cookies,
  scope: string,
  principalId: string,
  role: "viewer" | "editor",
  kind: "group" | "user" = "user",
) {
  const response = await app.inject({
    method: "PUT",
    url: "/api/access/assignments",
    cookies: admin,
    headers: { origin },
    payload: { scope, role, kind, principalId },
  });
  expect(response.statusCode, response.body).toBe(204);
}
function write(cookies: Cookies, token: string, rule: Rule, verb = "create") {
  return app.inject({
    method: "PUT",
    url: "/api/rules/" + rule.id,
    cookies,
    headers: { origin },
    payload: { token, verb, rule },
  });
}
function draftRule(
  id: string,
  source: string,
  destination: string,
  service = "https",
): Rule {
  return {
    id,
    name: id,
    source: [source],
    destination: [destination],
    service: [service],
    action: "allow",
    enabled: true,
    comment: "",
    ticketReference: "",
    owner: { kind: "group", id: "not-the-author" },
  };
}
it("projects Coverage, global numbers, Zone data and open draft overlaps before serving REST reads or writes", async () => {
  const remote = await seedCoverage(db, zone);
  const privatePath = {
    source: { address: "192.0.2.217" },
    destination: { address: "10.29.0.17", managedNsgId: remote.managedNsgId },
    protocol: "udp",
    port: 53,
  };
  await sql`insert into admin_tool_paths(tenant_id, revision, additions)
    values(${tenantId}, 1, ${JSON.stringify([
      privatePath,
      { ...privatePath, destination: { address: "10.29.0.17" } },
    ])}::jsonb)`.execute(db);
  const admin = await session("root"),
    aid = randomUUID(),
    bid = randomUUID(),
    group = randomUUID();
  const alice = await session(aid, false),
    bob = await session(bid, false);
  await grant(admin, "vnet:" + zone.vnetId, group, "viewer", "group");
  await db
    .updateTable("auth_session")
    .set({ group_ids: [group], group_checked_at: new Date() })
    .where("object_id", "=", aid)
    .execute();
  await grant(admin, "zone:" + zone.id, bid, "editor");
  const initial = await read(alice);
  expect(initial.ruleNumbers).toEqual({ "local-a": 1, "local-b": 4 });
  expect(initial.totalRules).toBe(4);
  expect(initial.zones.map((z) => z.id)).toEqual([zone.id]);
  expect(initial.zoneNames).toContainEqual({
    id: remote.id,
    name: remote.name,
  });
  expect(JSON.stringify(initial)).not.toContain(remote.managedNsgId);
  expect((await read(bob)).ruleNumbers).toEqual(initial.ruleNumbers);
  const overview = (await app.inject({ url: "/api/zones", cookies: alice }))
    .body;
  expect(overview).toContain(zone.name);
  expect(overview).toContain(JSON.stringify({ zoneId: zone.id }).slice(1, -1));
  expect(overview).not.toContain(remote.subnetId);
  const editorOverview = await app.inject({ url: "/api/zones", cookies: bob });
  expect(editorOverview.statusCode).toBe(200);
  expect(editorOverview.body).not.toContain(remote.subnetId);

  const detail = (id: string) =>
    app.inject({ url: "/api/zones/" + id + "/rules", cookies: alice });
  const committed = await detail(zone.id);
  expect(committed.statusCode).toBe(200);
  expect(
    committed
      .json<{ rules: { id: string; number: number }[] }>()
      .rules.map((r) => [r.id, r.number]),
  ).toEqual(Object.entries(initial.ruleNumbers));
  expect((await detail(remote.id)).statusCode).toBe(404);
  const raw = (
    await app.inject({
      url: "/api/environments/" + envId + "/inventory",
      cookies: bob,
    })
  ).body;
  expect(raw).not.toContain(remote.managedNsgId);
  expect(raw).not.toContain(remote.prefixes[0]);
  const bobState = await read(bob);
  const inUse = await replica.inject({
    method: "DELETE",
    url: "/api/objects/services/https",
    headers: { origin },
    cookies: bob,
    payload: { token: bobState.token },
  });
  expect(inUse.statusCode, inUse.body).toBe(422);
  expect(inUse.json<unknown>()).toEqual({
    usedBy: [{ kind: "rule", id: "local-b", name: "Sandbox HTTPS" }],
  });
  expect((await read(bob)).token).toBe(bobState.token);
  const newRule = draftRule("request", zone.id, remote.id);
  expect((await write(alice, initial.token, newRule)).statusCode).toBe(403);
  await grant(admin, "vnet:" + zone.vnetId, group, "editor", "group");
  const added = await write(alice, initial.token, newRule);
  expect(added.statusCode, added.body).toBe(200);
  const draft = added.json<RuleWorkspace>();
  expect(draft.ruleNumbers).toEqual({
    "local-a": 1,
    "prod-https": 2,
    "local-b": 4,
    request: 5,
  });
  expect(draft.throughChangeSet).toEqual(["prod-https"]);
  // Draft overlap widens Rule reads. The Zone lens remains on the committed, authorized Zone.
  expect((await detail(remote.id)).statusCode).toBe(404);
  expect((await detail(zone.id)).body).toBe(committed.body);
  expect((await read(bob)).ruleNumbers).toEqual(initial.ruleNumbers);
  const other = await write(
    bob,
    (await read(bob)).token,
    draftRule("dns-request", zone.id, remote.id, "dns"),
  );
  expect(other.statusCode, other.body).toBe(200);
  expect(other.json<RuleWorkspace>().throughChangeSet).toEqual(["prod-dns"]);
  expect(other.json<RuleWorkspace>().rules.map((r) => r.id)).not.toContain(
    "request",
  );
  expect((await read(alice)).rules.map((r) => r.id)).not.toContain(
    "dns-request",
  );
  expect((await write(alice, initial.token, newRule, "edit")).statusCode).toBe(
    409,
  );
  const publisher = await read(admin);
  const publishedRule = ruleById(publisher, "prod-https");
  const pending = await write(
    admin,
    publisher.token,
    { ...publishedRule, comment: "Private review" },
    "edit",
  );
  expect(pending.statusCode, pending.body).toBe(200);
  const warning = (cookies: Cookies) =>
    replica.inject({
      url: "/api/change-sets/overlap?kind=rule&id=prod-https",
      cookies,
    });
  expect((await warning(alice)).json<unknown>()).toEqual({ touched: true });
  expect((await warning(bob)).json<unknown>()).toEqual({ touched: false });
  const hidden = ruleById(publisher, "prod-dns");
  expect((await write(alice, draft.token, hidden, "edit")).statusCode).toBe(
    404,
  );
  const table = (payload: Record<string, unknown>) =>
    app.inject({
      method: "POST",
      url: "/api/rules/actions",
      cookies: alice,
      headers: { origin },
      payload: { token: draft.token, ...payload },
    });
  expect(
    (await table({ verb: "delete", ids: ["local-a", "prod-dns"] })).statusCode,
  ).toBe(404);
  expect(
    (
      await table({
        verb: "move",
        ids: ["local-a"],
        target: "prod-dns",
        side: "before",
      })
    ).statusCode,
  ).toBe(404);
  await readyPreview(alice);
  const url =
    "/api/change-sets/" +
    currentDraft(draft).id +
    "/previews/" +
    String(currentDraft(draft).revision);
  const artifact = (await app.inject({ url, cookies: alice })).json<{
    artifact: DraftPreview;
  }>().artifact;
  expect(artifact.status).toBe("ready");
  expect(JSON.stringify(artifact)).toContain(zone.managedNsgId);
  expect(JSON.stringify(artifact)).not.toContain(remote.managedNsgId);
  expect(JSON.stringify(artifact)).not.toContain(privatePath.source.address);
  const { id, revision } = currentDraft(draft);
  const stored = await sql<{
    result: DraftPreview;
  }>`select result from change_set_preview
    where set_id=${id} and revision=${revision}`.execute(db);
  expect(JSON.stringify(stored.rows[0]?.result)).toContain(
    privatePath.source.address,
  );
  expect((await app.inject({ url, cookies: bob })).statusCode).toBe(404);
  const summary = (
    await app.inject({
      url: "/api/change-sets/current/preview",
      cookies: alice,
    })
  ).json<unknown>();
  expect(summary).toMatchObject({
    token: draft.token,
    affectedZoneIds: [zone.id],
    missingEditorScopes: [],
    summary: { nsgs: 1 },
  });
  expect(JSON.stringify(summary)).not.toContain(privatePath.source.address);
  // Under four-eyes, the remote Zone requires approval. Under none it needs an editor.
  await db
    .updateTable("instance_commit_policy")
    .set({ approval_level: "none" })
    .execute();
  const editorOnly = await app.inject({
    url: "/api/change-sets/current/preview",
    cookies: alice,
  });
  expect(editorOnly.json()).toMatchObject({
    missingEditorScopes: ["zone:remote"],
  });
  // Pre-017 artifacts remain readable under the same current Zone grants.
  await sql`update change_set_preview set result=result-'toolPaths'
    where set_id=${id} and revision=${revision}`.execute(db);
  const legacy = await app.inject({
    url: "/api/change-sets/current/preview",
    cookies: alice,
  });
  expect(legacy.statusCode).toBe(200);
  expect(legacy.json()).toMatchObject({
    summary: { status: "ready", nsgs: 1 },
  });
  expect(legacy.json()).not.toHaveProperty("summary.toolPaths");
  const moved = await table({
    verb: "move",
    ids: ["local-b"],
    target: "local-a",
    side: "before",
  });
  expect(moved.statusCode).toBe(200);
  expect(moved.json<RuleWorkspace>().ruleNumbers).toEqual({
    "local-b": 1,
    "local-a": 2,
    "prod-https": 3,
    request: 5,
  });
  await grant(admin, "instance", aid, "viewer");
  expect((await read(alice)).rules.map((r) => r.id)).toEqual([
    "local-b",
    "local-a",
    "prod-https",
    "prod-dns",
    "request",
  ]);
  await db
    .updateTable("auth_session")
    .set({ group_checked_at: new Date(0) })
    .where("object_id", "=", aid)
    .execute();
  expect(
    (await write(alice, moved.json<RuleWorkspace>().token, newRule, "edit"))
      .statusCode,
  ).toBe(403);
}, 20_000);

it("admits Rule warnings through a private overlap and masks costs outside the reader's Zones", async () => {
  const remote = await seedCoverage(db, zone);
  const admin = await session("warning-coverage-admin");
  const authorId = randomUUID(),
    viewerId = randomUUID();
  await grant(admin, "zone:" + zone.id, authorId, "editor");
  await grant(admin, "zone:" + zone.id, viewerId, "viewer");
  const author = await session(authorId, false),
    viewer = await session(viewerId, false);
  const warnings = (cookies: Cookies, id: string, token: string) =>
    app.inject({
      url: "/api/rules/" + id + "/warnings",
      cookies,
      query: { token },
    });
  const start = await read(author),
    readOnly = await read(viewer);
  const local = await warnings(viewer, "local-b", readOnly.token);
  expect(local.statusCode, local.body).toBe(200);
  expect(local.json()).toMatchObject({ cost: { managedNsgCount: 1 } });
  expect((await warnings(author, "prod-https", start.token)).statusCode).toBe(
    404,
  );
  const saved = await write(
    author,
    start.token,
    draftRule("private-crossing", zone.id, remote.id),
  );
  expect(saved.statusCode, saved.body).toBe(200);
  const opened = saved.json<RuleWorkspace>();
  expect(opened.throughChangeSet).toEqual(["prod-https"]);
  const overlap = await warnings(author, "prod-https", opened.token);
  expect(overlap.statusCode, overlap.body).toBe(200);
  expect(overlap.json()).toMatchObject({ cost: null });
  expect(overlap.body).not.toMatch(
    /manyManagedNsgs|writesNothing|managedNsgCount|nsgRuleCount/,
  );
  expect((await warnings(author, "prod-dns", opened.token)).statusCode).toBe(
    404,
  );
  expect((await warnings(author, "prod-https", start.token)).statusCode).toBe(
    409,
  );
  expect(
    (await warnings(viewer, "prod-https", readOnly.token)).statusCode,
  ).toBe(404);
  expect((await read(author)).token).toBe(opened.token);
}, 20_000);

it("applies current Roles to each recorded Zone parent, including after a grant is revoked", async () => {
  const other = await seedCoverage(db, zone);
  const nextEnvironment = randomUUID();
  const admin = await session("scope-history");
  await sql`insert into environment(id,tenant_id,name,scope,deployment_mode,nsg_pattern,
      resource_group_pattern,checked_at,next_check_at,inventory)
    select ${nextEnvironment},tenant_id,'Moved',scope,deployment_mode,nsg_pattern,
      resource_group_pattern,checked_at,next_check_at,inventory from environment where id=${envId}`.execute(
    db,
  );
  await db
    .updateTable("environment_member")
    .set({ environment_id: nextEnvironment })
    .where("resource", "=", "/subscriptions/" + coverageSubscription)
    .execute();
  // Two committed intervals of the same Zone, each with a different VNet and Environment.
  await db.insertInto("rule_base_version").values({ number: 1 }).execute();
  await db
    .updateTable("rule_base_value")
    .set({ end_version: 1 })
    .where("kind", "=", "zone")
    .where("id", "=", zone.id)
    .execute();
  await db
    .insertInto("rule_base_value")
    .values({
      kind: "zone",
      id: zone.id,
      first_version: 1,
      end_version: null,
      value: JSON.stringify({
        ...zone,
        environmentId: nextEnvironment,
        vnetId: other.vnetId,
        subnetId: "relocated-edge",
        name: "Relocated edge",
      }),
    })
    .execute();
  async function viewer(scope: string) {
    const id = randomUUID();
    await grant(admin, scope, id, "viewer");
    return { id, cookies: await session(id, false) };
  }
  async function change(cookies: Cookies) {
    const response = await app.inject({
      url: "/api/versions/compare?from=0&to=1",
      cookies,
    });
    expect(response.statusCode).toBe(200);
    return response
      .json<{
        changes: {
          kind: string;
          id: string;
          change: string;
          before?: { vnetId: string };
          after?: { vnetId: string };
        }[];
      }>()
      .changes.find((r) => r.kind === "zone" && r.id === zone.id);
  }
  const oldVnet = await viewer("vnet:" + zone.vnetId);
  const oldEnvironment = await viewer("environment:" + envId);
  const newVnet = await viewer("vnet:" + other.vnetId);
  const newEnvironment = await viewer("environment:" + nextEnvironment);
  for (const reader of [oldVnet, oldEnvironment]) {
    const row = await change(reader.cookies);
    expect(row).toMatchObject({
      change: "removed",
      before: { vnetId: zone.vnetId, environmentId: envId },
    });
    expect(row).not.toHaveProperty("after");
  }
  for (const reader of [newVnet, newEnvironment]) {
    const row = await change(reader.cookies);
    expect(row).toMatchObject({
      change: "added",
      after: { vnetId: other.vnetId, environmentId: nextEnvironment },
    });
    expect(row).not.toHaveProperty("before");
  }
  await grant(admin, "vnet:" + other.vnetId, oldVnet.id, "viewer");
  expect(await change(oldVnet.cookies)).toMatchObject({ change: "changed" });
  expect(
    (
      await app.inject({
        method: "DELETE",
        url: "/api/access/assignments",
        headers: { origin },
        cookies: admin,
        payload: {
          kind: "user",
          principalId: oldVnet.id,
          scope: "vnet:" + zone.vnetId,
        },
      })
    ).statusCode,
  ).toBe(204);
  const retained = await change(oldVnet.cookies);
  expect(retained).toMatchObject({
    change: "added",
    after: { vnetId: other.vnetId },
  });
  expect(retained).not.toHaveProperty("before");
  // The old Environment still covers its recorded Zone even when today's catalog has lost that VNet.
  await db
    .deleteFrom("network_observation")
    .where("environment_id", "=", envId)
    .execute();
  expect(
    (
      await sql`select from access_scope where key=${"vnet:" + zone.vnetId}`.execute(
        db,
      )
    ).rows,
  ).toHaveLength(0);
  expect(await change(oldEnvironment.cookies)).toMatchObject({
    change: "removed",
    before: { vnetId: zone.vnetId },
  });
});

it("keeps only the author's effective zero-Coverage edits in a retained private Preview", async () => {
  await seedCoverage(db, zone);
  const admin = await session("preview-admin");
  const author = randomUUID();
  await grant(admin, "zone:" + zone.id, author, "editor");
  const reader = await session(author, false);
  const first = await write(
    reader,
    (await read(reader)).token,
    draftRule("original-zero", "vnet-tag", "vnet-tag"),
  );
  expect(first.statusCode).toBe(200);
  const state = first.json<RuleWorkspace>();
  const set = currentDraft(state);
  await readyPreview(reader);
  const url =
    "/api/change-sets/" + set.id + "/previews/" + String(set.revision);
  async function edits() {
    const response = await app.inject({ url, cookies: reader });
    expect(response.statusCode).toBe(200);
    return response
      .json<{ artifact: DraftPreview }>()
      .artifact.edits.map((e) => e.id);
  }
  expect(await edits()).toEqual(["original-zero"]);
  const second = await write(
    reader,
    state.token,
    draftRule("later-zero", "vnet-tag", "vnet-tag"),
  );
  expect(second.statusCode).toBe(200);
  expect(await edits()).toEqual(["original-zero"]);
  // A subsequent publication archives the earlier effective operations during Rebase.
  await db
    .updateTable("instance_commit_policy")
    .set({ approval_level: "none" })
    .execute();
  const publisher = await read(admin);
  const changed = await write(
    admin,
    publisher.token,
    { ...ruleById(publisher, "local-a"), comment: "Reviewed" },
    "edit",
  );
  expect(changed.statusCode).toBe(200);
  const published = changed.json<RuleWorkspace>();
  await readyPreview(admin);
  expect(
    (
      await post(app, admin, {
        setId: currentDraft(published).id,
        revision: currentDraft(published).revision,
        token: published.token,
        description: "Advance the base",
      })
    ).statusCode,
  ).toBe(201);
  expect(
    (
      await sql`select from superseded_operation where set_id=${set.id} and kind='rule' and revision=${set.revision}`.execute(
        db,
      )
    ).rows,
  ).toHaveLength(1);
  expect(await edits()).toEqual(["original-zero"]);
}, 20000);

it("uses published authorship for zero-Coverage Rules and filters each side of Version comparisons", async () => {
  await seedCoverage(db, zone);
  const authorId = randomUUID(),
    readerId = randomUUID();
  const author = await session(authorId, false),
    reader = await session(readerId, false),
    admin = await session("admin");
  await grant(admin, "subscription:" + subscriptionId, authorId, "editor");
  await grant(admin, "zone:" + zone.id, readerId, "viewer");
  await db
    .updateTable("instance_commit_policy")
    .set({ approval_level: "none" })
    .execute();
  const zero = draftRule("external-only", "vnet-tag", "vnet-tag");
  zero.owner = { kind: "user", id: readerId };
  const saved = (
    await write(author, (await read(author)).token, zero)
  ).json<RuleWorkspace>();
  expect(saved.rules.map((r) => r.id)).toContain(zero.id);
  expect((await read(reader)).rules.map((r) => r.id)).not.toContain(zero.id);
  await grant(admin, "instance", authorId, "editor");
  await readyPreview(author);
  expect(
    (
      await post(app, author, {
        setId: currentDraft(saved).id,
        revision: currentDraft(saved).revision,
        token: saved.token,
        description: "External",
      })
    ).statusCode,
  ).toBe(201);
  await sql`delete from scope_assignment where principal_id=${authorId}::uuid and scope='instance'`.execute(
    db,
  );
  expect((await read(author)).rules.map((r) => r.id)).toContain(zero.id);
  expect((await read(reader)).rules.map((r) => r.id)).not.toContain(zero.id);
  const compare = (cookies: Cookies) =>
    app.inject({ url: "/api/versions/compare?from=0&to=1", cookies });
  // Older Versions can contain nested, unrecognized properties or unlisted settings.
  await sql`delete from version_fact where kind='setting' and id='alertChannel'`.execute(
    db,
  );
  await sql`insert into version_fact(kind,id,first_version,end_version,value) values
    ('setting','alertChannel',0,1,'{"kind":"webhook","format":"json","secretName":"first","legacyField":"fixture-private"}'),
    ('setting','alertChannel',1,null,'{"kind":"webhook","format":"teams","secretName":"second","legacyField":"fixture-private"}'),
    ('setting','oldPrivateKey',1,null,'"fixture-private"')`.execute(db);
  const publicDiff = await compare(admin);
  expect(publicDiff.statusCode, publicDiff.body).toBe(200);
  expect(publicDiff.body).not.toContain("fixture-private");
  expect(publicDiff.body).not.toContain("legacyField");
  expect(publicDiff.body).not.toContain("oldPrivateKey");
  expect(
    publicDiff
      .json<{ changes: { id: string; before: unknown; after: unknown }[] }>()
      .changes.find((c) => c.id === "alertChannel"),
  ).toMatchObject({
    before: { kind: "webhook", format: "json", secretName: "first" },
    after: { kind: "webhook", format: "teams", secretName: "second" },
  });
  await sql`update version_fact set value='{"kind":"webhook","format":"json","secretName":"first","legacyField":"different-private-value"}'
    where kind='setting' and id='alertChannel' and first_version=1`.execute(db);
  const onlyPrivate = await compare(admin);
  expect(onlyPrivate.body).not.toContain("alertChannel");
  expect(onlyPrivate.body).not.toContain("different-private-value");
  expect((await compare(reader)).body).not.toContain("alertChannel");
  expect((await compare(reader)).body).not.toContain(zero.id);
  expect((await compare(author)).body).toContain(zero.id);
  expect(
    (await app.inject({ url: "/api/versions/1/export", cookies: author }))
      .statusCode,
  ).toBe(403);
  await grant(admin, "instance", readerId, "viewer");
  expect((await read(reader)).rules.map((r) => r.id)).toContain(zero.id);
}, 20_000);

it("filters Rebase position neighbourhoods and overlap warnings with the current reader's Coverage", async () => {
  await seedCoverage(db, zone);
  const publisher = await session("publisher"),
    id = randomUUID(),
    editor = await session(id, false);
  await grant(publisher, "zone:" + zone.id, id, "editor");
  await db
    .updateTable("instance_commit_policy")
    .set({ approval_level: "none" })
    .execute();
  const state = await read(publisher);
  const rule = ruleById(state, "local-b");
  // Local-a and local-b must compete so both moves really require a decision.
  const seed = await write(
    publisher,
    state.token,
    { ...rule, action: "allow", service: ["dns"] },
    "edit",
  );
  const middle = await app.inject({
    method: "PUT",
    url: "/api/rules/pivot",
    cookies: publisher,
    headers: { origin },
    payload: {
      token: seed.json<RuleWorkspace>().token,
      verb: "create",
      rule: draftRule("pivot", zone.id, zone.id),
      after: "local-a",
    },
  });
  expect(middle.statusCode, middle.body).toBe(200);
  const first = middle.json<RuleWorkspace>();
  await readyPreview(publisher);
  expect(
    (
      await post(app, publisher, {
        setId: currentDraft(first).id,
        token: first.token,
        revision: currentDraft(first).revision,
        description: "Competing Rules",
      })
    ).statusCode,
  ).toBe(201);
  const move = async (
    cookies: Cookies,
    ids: string[],
    target: string,
    side: string,
  ) => {
    const response = await app.inject({
      method: "POST",
      url: "/api/rules/actions",
      cookies,
      headers: { origin },
      payload: {
        token: (await read(cookies)).token,
        verb: "move",
        ids,
        target,
        side,
      },
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json<RuleWorkspace>();
  };
  await move(editor, ["local-a"], "pivot", "after");
  const hidden = ruleById(state, "prod-dns");
  await write(
    publisher,
    (await read(publisher)).token,
    { ...hidden, comment: "third party draft" },
    "edit",
  );
  const warning = await app.inject({
    url: "/api/change-sets/overlap?kind=rule&id=prod-dns",
    cookies: editor,
  });
  expect(warning.json()).toEqual({ touched: false });
  // Publish a concurrent move onto an adjacent hidden row.
  const concurrent = await move(publisher, ["local-b"], "pivot", "before");
  await readyPreview(publisher);
  await checkPersistedPreview(
    currentDraft(concurrent).id,
    currentDraft(concurrent).revision,
  );
  expect(
    (
      await post(replica, publisher, {
        setId: currentDraft(concurrent).id,
        token: concurrent.token,
        revision: currentDraft(concurrent).revision,
        description: "Reorder",
      })
    ).statusCode,
  ).toBe(201);
  const report = await app.inject({
    url: "/api/change-sets/current/conflicts",
    cookies: editor,
  });
  expect(report.statusCode).toBe(200);
  const result = report.json<{
    conflicts: {
      kind: string;
      entity_id: string;
      peer: string;
      position: { above: { id: string }[] };
    }[];
  }>();
  expect(result).toMatchObject({
    conflicts: [{ kind: "position", entity_id: "local-a", peer: "local-b" }],
  });
  expect(result.conflicts[0]?.position.above.map((r) => r.id)).toContain(
    "pivot",
  );
  expect(report.body).not.toContain("prod-dns");
  expect(report.body).not.toContain("prod-https");
}, 20_000);

it("resolves disabled Rules and nested bound IPs from pinned prefixes and rechecks an admitted edit after revocation", async () => {
  const remote = await seedCoverage(db, zone);
  const admin = await session("root"),
    editorId = randomUUID(),
    editor = await session(editorId, false);
  await grant(admin, "vnet:" + zone.vnetId, editorId, "editor");
  await grant(admin, "zone:" + remote.id, editorId, "editor");
  const objects = [
    {
      id: "bound",
      kind: "ip",
      address: "10.77.5.2",
      vnetBinding: [zone.vnetId.toUpperCase()],
    },
    { id: "group", kind: "addressGroup", members: ["bound"] },
    { id: "nested", kind: "addressGroup", members: ["group"] },
  ];
  const nested = {
    ...draftRule("bound-policy", "nested", "vnet-tag"),
    enabled: false,
  };
  await db
    .insertInto("rule_base_value")
    .values([
      ...objects.map((o) => ({
        kind: "address" as const,
        id: o.id,
        first_version: 0,
        end_version: null,
        value: JSON.stringify({ ...o, name: o.id }),
      })),
      {
        kind: "rule",
        id: nested.id,
        first_version: 0,
        end_version: null,
        value: JSON.stringify(nested),
      },
      {
        kind: "placement",
        id: nested.id,
        first_version: 0,
        end_version: null,
        value: JSON.stringify({ position: 4 }),
      },
    ])
    .execute();
  expect((await read(editor)).rules.map((r) => r.id)).not.toContain(nested.id);
  const stored = (
    await db
      .selectFrom("version_translation")
      .select("inventory")
      .where("version", "=", 0)
      .executeTakeFirstOrThrow()
  ).inventory;
  const inventory: PlacementInventory = {
    ...stored,
    subnets: (stored.subnets ?? []).map((s) =>
      s.id === zone.subnetId ? { ...s, prefixes: ["10.77.5.0/24"] } : s,
    ),
  };
  await sql`update legacy_version_translation set inventory=${JSON.stringify(inventory)}::jsonb where version=0`.execute(
    db,
  );
  const state = await read(editor);
  expect(ruleById(state, nested.id).enabled).toBe(false);
  const { response } = await db.transaction().execute(async (trx) => {
    await lockAccess(trx, true);
    const response = write(
      editor,
      state.token,
      { ...nested, comment: "Pending edit" },
      "edit",
    ).then((r) => r.statusCode);
    await expect
      .poll(
        async () =>
          (
            await sql<{
              waiting: boolean;
            }>`select exists (select 1 from pg_locks where locktype='advisory' and not granted
      and database=(select oid from pg_database where datname=current_database()) and classid=1314080582 and objid=66) as waiting`.execute(
              trx,
            )
          ).rows[0]?.waiting,
        { interval: 20 },
      )
      .toBe(true);
    await sql`delete from scope_assignment where principal_id=${editorId}::uuid and scope=${"vnet:" + zone.vnetId}`.execute(
      trx,
    );
    return { response };
  });
  expect(await response).toBe(404);
  const after = await read(editor);
  expect(after.ruleNumbers).toEqual({ "prod-https": 2, "prod-dns": 3 });
  expect(after.token).toBe(state.token);
  expect(after.changeSet).toBeNull();
}, 20_000);
