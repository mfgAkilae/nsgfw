import { versionWriteState } from "@nsgfw/engine";
import { randomUUID } from "node:crypto";
import {
  submitPreparedExpiries,
  publishApprovedExpiries,
  runRuleExpiry,
} from "@nsgfw/db";
import { expect, it, vi } from "vitest";
import { sql } from "kysely";
import {
  app,
  addSecondZone,
  readyPreview,
  replica,
  db,
  edit,
  envId,
  base,
  tenantId,
  restartServer,
  options,
  origin,
  post,
  session,
  zone,
  type Cookies,
} from "./publication-fixture.js";

const inbox = async (cookies: Cookies) => {
  const response = await app.inject({ url: "/api/me/inbox", cookies });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.headers["cache-control"]).toBe("no-store");
  return response.json<unknown[]>();
};

const put = (cookies: Cookies, url: string, payload: object) =>
  app.inject({ method: "PUT", url, headers: { origin }, cookies, payload });
it("inherits scoped levels, checks parent authority to loosen, and rechecks the approval after revocation", async () => {
  expect((await app.inject({ url: "/api/me/inbox" })).statusCode).toBe(401);
  const ownerId = randomUUID(),
    admin = await session(ownerId),
    id = randomUUID(),
    reviewer = await session(id, false);
  const env = "environment:" + envId,
    target = "zone:" + zone.id;
  const grant = (role: string) =>
    put(admin, "/api/access/assignments", {
      scope: env,
      principalId: id,
      kind: "user",
      role,
    });
  const level = (user: Cookies, scope: string, level: string | null) =>
    put(user, "/api/access/approval-level", { scope, level });
  expect(
    (await put(admin, "/api/instance/approval", { level: "none" })).statusCode,
  ).toBe(204);
  expect((await grant("admin")).statusCode).toBe(204);
  expect((await level(reviewer, env, "four-eyes")).statusCode).toBe(204);
  expect((await level(reviewer, env, "approver")).statusCode).toBe(403);
  expect((await level(reviewer, target, "approver")).statusCode).toBe(204);
  expect((await level(admin, target, null)).statusCode).toBe(204);
  const tree = await app.inject({ url: "/api/access", cookies: reviewer });
  expect(tree.json<{ nodes: unknown[] }>().nodes).toContainEqual(
    expect.objectContaining({
      key: target,
      approvalLevel: null,
      effectiveApprovalLevel: "four-eyes",
    }),
  );
  const draft = await edit(admin, "scoped", "Scoped", "create");
  const path = "/api/change-sets/" + draft.setId;
  const list = (
    await app.inject({ url: "/api/change-sets", cookies: admin })
  ).json<{ token: string }>();
  expect(
    (
      await put(admin, path + "/details", {
        token: list.token,
        description: "Scoped approval",
        ticket: "",
      })
    ).statusCode,
  ).toBe(204);
  const decision = (cookies: Cookies, decision: string) =>
    app.inject({
      method: "POST",
      url: path + "/decision",
      cookies,
      headers: { origin },
      payload: { revision: draft.revision, decision },
    });
  await restartServer("app", {
    checkPlannedPolicies: (writes) => {
      expect(writes.map((w) => w.resourceId)).toContain(zone.managedNsgId);
      return Promise.resolve({ blocked: true, findings: [] });
    },
  });
  expect((await decision(admin, "submit")).statusCode).toBe(409);
  await restartServer("app", {});
  expect((await decision(admin, "submit")).statusCode).toBe(204);
  expect((await decision(admin, "approve")).statusCode).toBe(403);
  expect(await inbox(admin)).toEqual([]);
  expect((await grant("approver")).statusCode).toBe(204);
  await sql`update auth_session set auth_time=clock_timestamp()-interval '16 minutes' where object_id=${id}`.execute(
    db,
  );
  expect((await decision(reviewer, "approve")).statusCode).toBe(428);
  const fresh = await session(id, false);
  expect(await inbox(fresh)).toEqual([
    { id: draft.setId, revision: draft.revision, kind: "approval" },
  ]);
  const review = await app.inject({
    url: path + "/previews/" + String(draft.revision),
    cookies: fresh,
  });
  expect(review.statusCode, review.body).toBe(200);
  expect((await decision(fresh, "approve")).statusCode).toBe(204);
  expect(await inbox(fresh)).toEqual([]);
  expect(await inbox(admin)).toEqual([
    { id: draft.setId, revision: draft.revision, kind: "commit" },
  ]);
  const current = await app.inject({
    url: "/api/change-sets/current/preview",
    cookies: admin,
  });
  const request = { ...draft, token: current.json<{ token: string }>().token };
  // Revoke while the replica is outside its publication transaction performing
  // the provider read. Its earlier successful approval check must not publish.
  let notify!: () => void, release!: () => void;
  const checking = new Promise<void>((resolve) => {
    notify = resolve;
  });
  const resume = new Promise<void>((resolve) => {
    release = resolve;
  });
  await restartServer("replica", {
    commitPrecheck: async () => {
      notify();
      await resume;
      return null;
    },
  });
  const pending = post(replica, admin, request).then((response) => response);
  try {
    await Promise.race([
      checking,
      pending.then((response) => {
        throw new Error("Unexpected early Commit: " + response.body);
      }),
    ]);
    expect((await grant("viewer")).statusCode).toBe(204);
  } finally {
    release();
  }
  expect((await pending).json()).toEqual({ reason: "approvalRequired" });
  expect((await grant("approver")).statusCode).toBe(204);
  await restartServer("replica", {
    commitPrecheck: async () => {
      await sql`update instance_recovery set check_pending=true`.execute(db);
      return null;
    },
  });
  const fenced = await post(replica, admin, request);
  expect(fenced.statusCode).toBe(409);
  expect(fenced.json()).toEqual({ reason: "recoveryGateClosed" });
  await sql`update instance_recovery set check_pending=false,checked_at=clock_timestamp()`.execute(
    db,
  );
  const group = randomUUID();
  expect(
    (
      await put(admin, "/api/access/assignments", {
        scope: env,
        principalId: group,
        kind: "group",
        role: "approver",
      })
    ).statusCode,
  ).toBe(204);
  expect((await grant("viewer")).statusCode).toBe(204);
  const positive = await session(id, false, [group]);
  const state = async () =>
    (
      await app.inject({ url: "/api/change-sets/reviews", cookies: admin })
    ).json<{ state: string }[]>()[0]?.state;
  expect(await state()).toBe("approved");
  const groups = vi.fn(() => Promise.resolve<string[]>([]));
  await restartServer("app", {
    identityProvider: {
      ...options.identityProvider,
      directory: { groups, search: () => Promise.resolve([]) },
    },
  });
  const negative = await session(id, false);
  expect(
    (await app.inject({ url: "/api/session", cookies: negative })).statusCode,
  ).toBe(200);
  expect(groups).toHaveBeenCalledWith(id);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/auth/logout",
        cookies: negative,
        headers: { origin },
      })
    ).statusCode,
  ).toBe(204);
  expect(await state()).toBe("submitted");
  expect(await inbox(admin)).toEqual([]);
  expect(await inbox(fresh)).toEqual([]);
  expect(await inbox(positive)).toEqual([]);
  expect((await decision(positive, "approve")).statusCode).toBe(403);
  expect((await grant("approver")).statusCode).toBe(204);
  expect(await inbox(positive)).toEqual([]);
  expect(await state()).toBe("approved");
  expect((await grant("viewer")).statusCode).toBe(204);
  expect((await post(app, admin, request)).json()).toEqual({
    reason: "approvalRequired",
  });
  const restored = await session(id, false, [group]);
  expect(await state()).toBe("approved");
  for (const cookies of [reviewer, fresh, positive, restored])
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/auth/logout",
          cookies,
          headers: { origin },
        })
      ).statusCode,
    ).toBe(204);
  expect(await state()).toBe("approved");
  await sql`update bearer_membership set checked_at=clock_timestamp()-interval '16 minutes' where tenant_id=${tenantId} and object_id=${id}::uuid`.execute(
    db,
  );
  expect(await state()).toBe("submitted");
  expect((await grant("approver")).statusCode).toBe(204);
  expect(await state()).toBe("approved");
  await restartServer("replica", {
    verifyBearer: (token) => {
      if (token !== "reviewer" && token !== "owner")
        return Promise.reject(new Error("Unexpected fixture token"));
      return Promise.resolve({
        id: token === "owner" ? ownerId : id,
        tenantId,
        kind: "user",
        name: token,
        instanceAdmin: token === "owner",
        expiresAt: Math.floor(Date.now() / 1000) + 120,
      });
    },
  });
  const denied = await replica.inject({
    method: "POST",
    url: path + "/decision",
    headers: { authorization: "Bearer reviewer" },
    payload: { decision: "approve", revision: draft.revision },
  });
  expect(denied.statusCode).toBe(403);
  const published = await replica.inject({
    method: "POST",
    url: "/api/versions",
    headers: { authorization: "Bearer owner" },
    payload: request,
  });
  expect(published.statusCode, published.body).toBe(201);
}, 30000);

it("submits a Deny prepared by a pre-029 worker once and respects rejection", async () => {
  const owner = await session(randomUUID());
  const ruleId = "rolling-deny";
  await put(owner, "/api/instance/approval", { level: "none" });
  const draft = await edit(owner, ruleId, "Deny", "create", {
    expiryDate: "2099-03-15",
  });
  expect((await post(app, owner, draft)).statusCode).toBe(201);
  await put(owner, "/api/instance/approval", { level: "four-eyes" });
  const sweep = () =>
    runRuleExpiry(
      db,
      { tenantId, paths: options.paths },
      new Date("2099-03-16"),
    );
  await sweep();
  // A 028 worker leaves the description empty and creates no submission.
  const legacy = await sql<{ id: string; revision: number }>`
    with removed as (
      delete from change_set_submission where set_id=(
        select set_id from rule_expiry_action where tenant_id=${tenantId} and rule_id=${ruleId}
      ) returning set_id
    )
    update change_set s set description='' from removed where s.id=removed.set_id
    returning s.id,s.revision`.execute(db);
  const proposal = legacy.rows[0];
  if (!proposal) throw new Error("Missing tool-owned expiry proposal");
  await sweep();
  const restored = await sql<{ description: string; policy_pending: boolean }>`
    select s.description,u.policy_pending from change_set s join change_set_submission u
      on u.set_id=s.id and u.revision=s.revision where s.id=${proposal.id}`.execute(
    db,
  );
  expect(restored.rows).toEqual([
    {
      description: "Disable expired deny Rule " + ruleId,
      policy_pending: true,
    },
  ]);
  const reviews = async () =>
    (
      await app.inject({ url: "/api/change-sets/reviews", cookies: owner })
    ).json<{ id: string }[]>();
  await expect
    .poll(async () => {
      await submitPreparedExpiries(
        db,
        tenantId,
        () => Promise.resolve({ blocked: false, findings: [] }),
        options.paths,
      );
      return (await reviews()).map((r) => r.id);
    })
    .toContain(proposal.id);
  const rejected = await app.inject({
    method: "POST",
    url: "/api/change-sets/" + proposal.id + "/decision",
    cookies: owner,
    headers: { origin },
    payload: {
      decision: "reject",
      revision: proposal.revision,
      comment: "Keep Deny",
    },
  });
  expect(rejected.statusCode, rejected.body).toBe(204);
  await sweep();
  const open =
    await sql`select from change_set_submission where set_id=${proposal.id}`.execute(
      db,
    );
  expect(open.rows).toHaveLength(0);
}, 30000);

it.each(["protected", "mixed", "rejected"] as const)(
  "routes the expired deny Change set to its authorized actor (%s)",
  async (scenario) => {
    const mixed = scenario === "mixed";
    if (mixed) await addSecondZone("other", zone.settings.egressPosture, true);
    const owner = await session(randomUUID());
    expect(
      (await put(owner, "/api/instance/approval", { level: "none" }))
        .statusCode,
    ).toBe(204);
    const draft = await edit(owner, "temporary-deny", "Deny", "create", {
      expiryDate: "2099-03-15",
    });
    expect((await post(app, owner, draft)).statusCode).toBe(201);
    const policy = await db
      .selectFrom("version_translation")
      .select(["nsgs", "inventory"])
      .where("version", "=", 1)
      .executeTakeFirstOrThrow();
    for (const nsg of versionWriteState({ ...policy, base }).nsgs)
      await db
        .updateTable("deployed_state")
        .set({ value: JSON.stringify(nsg) })
        .where("environment_id", "=", envId)
        .where("resource_id", "=", nsg.managedNsgId)
        .execute();
    const settings = {
      tenantId,
      paths: options.paths,
      publicOrigin: origin,
      accessContact: options.accessContact,
    };
    expect(
      (await put(owner, "/api/instance/approval", { level: "four-eyes" }))
        .statusCode,
    ).toBe(204);
    if (mixed)
      expect(
        (
          await put(owner, "/api/access/approval-level", {
            scope: "zone:other",
            level: "none",
          })
        ).statusCode,
      ).toBe(204);
    await runRuleExpiry(db, settings, new Date("2099-03-16T00:00:00Z"));
    const denied = vi.fn(() =>
      Promise.resolve({ blocked: true, findings: [] }),
    );
    await expect
      .poll(async () => {
        await submitPreparedExpiries(db, tenantId, denied, options.paths);
        return denied.mock.calls.length;
      })
      .toBeGreaterThan(0);
    expect(
      (
        await app.inject({ url: "/api/change-sets/reviews", cookies: owner })
      ).json(),
    ).toEqual([]);
    expect(await inbox(owner)).toEqual([]);
    await submitPreparedExpiries(
      db,
      tenantId,
      () => Promise.resolve({ blocked: false, findings: [] }),
      options.paths,
    );
    const rows = (
      await app.inject({ url: "/api/change-sets/reviews", cookies: owner })
    ).json<{ id: string; revision: number }[]>();
    const row = rows[0];
    if (!row) throw new Error("Missing expiry submission");
    const reviewerId = randomUUID(),
      group = randomUUID();
    expect(
      (
        await put(owner, "/api/access/assignments", {
          scope: "instance",
          kind: "group",
          role: "approver",
          principalId: group,
        })
      ).statusCode,
    ).toBe(204);
    const reviewer = await session(reviewerId, false, [group]);
    const approve = () =>
      app.inject({
        method: "POST",
        url: "/api/change-sets/" + row.id + "/decision",
        cookies: reviewer,
        headers: { origin },
        payload: { decision: "approve", revision: row.revision },
      });
    expect(await inbox(owner)).toEqual([
      { id: row.id, revision: row.revision, kind: "approval" },
    ]);
    const groupOnlyId = randomUUID();
    const old = await session(groupOnlyId, false);
    await session(groupOnlyId, false, [group]);
    expect(await inbox(old)).toEqual([
      { id: row.id, revision: row.revision, kind: "approval" },
    ]);
    expect(
      (
        await app.inject({
          url:
            "/api/change-sets/" + row.id + "/previews/" + String(row.revision),
          cookies: old,
        })
      ).statusCode,
    ).toBe(200);
    await session(groupOnlyId, false, []);
    const withoutMembership = await app.inject({
      url: "/api/me/inbox",
      cookies: old,
    });
    expect(withoutMembership.statusCode).toBe(403);
    expect(
      (
        await put(owner, "/api/access/assignments", {
          scope: "instance",
          kind: "user",
          role: "approver",
          principalId: groupOnlyId,
        })
      ).statusCode,
    ).toBe(204);
    expect(await inbox(old)).toEqual([
      { id: row.id, revision: row.revision, kind: "approval" },
    ]);
    if (scenario === "rejected") {
      const editorId = randomUUID();
      const editor = await session(editorId, false);
      expect(
        (
          await put(owner, "/api/access/assignments", {
            scope: "zone:" + zone.id,
            principalId: editorId,
            kind: "user",
            role: "editor",
          })
        ).statusCode,
      ).toBe(204);
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/change-sets/" + row.id + "/decision",
            cookies: owner,
            headers: { origin },
            payload: {
              revision: row.revision,
              decision: "reject",
              comment: "Needs review",
            },
          })
        ).statusCode,
      ).toBe(204);
      expect(await inbox(editor)).toEqual([]);
      expect(await inbox(owner)).toEqual([
        { id: row.id, kind: "expiryEscalated", canTakeOver: true },
      ]);
      return;
    }
    await expect.poll(async () => (await approve()).statusCode).toBe(204);
    expect(await inbox(owner)).toEqual(
      mixed ? [{ id: row.id, kind: "expiryCommit", canTakeOver: true }] : [],
    );
    const notice =
      await sql`select from rule_expiry_notice where tenant_id=${tenantId} and reason='policyDenied' and audience='instanceAdmins'`.execute(
        db,
      );
    expect(notice.rows).toHaveLength(1);
    const versions = async () =>
      (
        await app.inject({ url: "/api/versions", cookies: owner })
      ).json<unknown>();
    const before = await versions();
    if (!mixed) {
      const enteredRecovery = vi.fn(async () => {
        await sql`update instance_recovery set since=clock_timestamp()`.execute(
          db,
        );
        return null;
      });
      await publishApprovedExpiries(db, settings, enteredRecovery);
      expect(enteredRecovery).toHaveBeenCalledTimes(1);
      expect(await versions()).toEqual(before);
      const forbidden = vi.fn(() => Promise.resolve(null));
      for (const mode of ["checking", "recovery"]) {
        await sql`update instance_recovery set check_pending=${mode === "checking"},since=case when ${mode === "recovery"} then clock_timestamp() end`.execute(
          db,
        );
        await restartServer("app", {});
        await publishApprovedExpiries(db, settings, forbidden);
        expect(forbidden).not.toHaveBeenCalled();
        const attempt = await app.inject({
          method: "POST",
          url: "/api/change-sets/" + row.id + "/decision",
          headers: { origin },
          cookies: owner,
          payload: { decision: "approve", revision: row.revision },
        });
        expect(attempt.statusCode, attempt.body).toBe(409);
        expect(await versions()).toEqual(before);
      }
      await sql`update instance_recovery set check_pending=false,since=null,checked_at=clock_timestamp()`.execute(
        db,
      );
    }
    const checked = vi.fn(() => Promise.resolve("fixture denies write"));
    const removed = await session(reviewerId, false, []);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/auth/logout",
          cookies: removed,
          headers: { origin },
        })
      ).statusCode,
    ).toBe(204);
    expect((await approve()).statusCode).toBe(403);
    await publishApprovedExpiries(db, settings, checked);
    expect(checked).not.toHaveBeenCalled();
    expect(await versions()).toEqual(before);
    expect(
      (
        await put(owner, "/api/access/assignments", {
          scope: "instance",
          kind: "user",
          role: "approver",
          principalId: reviewerId,
        })
      ).statusCode,
    ).toBe(204);
    await publishApprovedExpiries(db, settings, checked);
    if (mixed) {
      expect(checked).not.toHaveBeenCalled();
      const editorId = randomUUID(),
        editor = await session(editorId, false);
      expect(
        (
          await put(owner, "/api/access/assignments", {
            scope: "zone:other",
            principalId: editorId,
            kind: "user",
            role: "editor",
          })
        ).statusCode,
      ).toBe(204);
      expect(await inbox(editor)).toEqual([
        { id: row.id, kind: "expiryCommit", canTakeOver: true },
      ]);
      const takeOver = () =>
        app.inject({
          url: "/api/instance/rule-expiry/" + row.id + "/claim",
          method: "POST",
          headers: { origin },
          cookies: editor,
        });
      // An editor can later lose edit access to a protected Zone while keeping
      // the draft and the rights necessary to publish this approved proposal.
      const role = (level: string) =>
        put(owner, "/api/access/assignments", {
          scope: "instance",
          principalId: editorId,
          kind: "user",
          role: level,
        });
      expect((await role("editor")).statusCode).toBe(204);
      const ownDraft = await edit(editor, "own-draft", "Own draft", "create");
      await edit(editor, "own-second-edit", "Own second edit", "create");
      const savedOps = () =>
        db
          .selectFrom("rule_operation")
          .select(["rule_id", "author_id", "value"])
          .where("set_id", "=", ownDraft.setId)
          .orderBy("revision")
          .execute();
      const beforePark = await savedOps();
      expect(beforePark.map((op) => op.rule_id)).toEqual([
        "own-draft",
        "own-second-edit",
      ]);
      expect((await role("viewer")).statusCode).toBe(204);
      expect(await inbox(editor)).toEqual([
        { id: row.id, kind: "expiryCommit", canTakeOver: true },
      ]);
      const claim = await takeOver();
      expect(claim.statusCode, claim.body).toBe(200);
      expect((await takeOver()).statusCode).toBe(200);
      const list = async () =>
        (await app.inject({ url: "/api/change-sets", cookies: editor })).json<{
          sets: { id: string; ownerId: string; current: boolean }[];
        }>();
      expect((await list()).sets).toMatchObject([
        { id: row.id, ownerId: editorId, current: true },
        { id: ownDraft.setId, ownerId: editorId, current: false },
      ]);
      expect(await savedOps()).toEqual(beforePark);
      expect(await inbox(owner)).toEqual([]);
      await readyPreview(editor);
      const preview = (
        await app.inject({
          url: "/api/change-sets/current/preview",
          cookies: editor,
        })
      ).json<{ token: string; revision: number }>();
      expect(await inbox(editor)).toEqual([
        { id: row.id, revision: preview.revision, kind: "commit" },
      ]);
      const expected = await db
        .selectFrom("rule_operation")
        .select("value")
        .where("set_id", "=", row.id)
        .executeTakeFirstOrThrow();
      const commit = await post(app, editor, {
        setId: row.id,
        token: preview.token,
        revision: preview.revision,
        description: "Publish approved expiry",
      });
      expect(commit.statusCode, commit.body).toBe(201);
      expect(await inbox(editor)).toEqual([]);
      const exported = await app.inject({
        url: "/api/versions/2/export",
        cookies: owner,
      });
      expect(exported.statusCode, exported.body).toBe(200);
      expect(exported.json<{ rules: unknown[] }>().rules).toEqual([
        expected.value,
      ]);
      expect((await list()).sets).toMatchObject([
        { id: ownDraft.setId, ownerId: editorId, current: true },
      ]);
      expect(await savedOps()).toEqual(beforePark);
      expect((await role("editor")).statusCode).toBe(204);
      const followUp = await edit(
        editor,
        "own-draft",
        "Updated after parking",
        "edit",
      );
      expect(followUp.setId).toBe(ownDraft.setId);
      return;
    }
    expect(checked).toHaveBeenCalledOnce();
    expect(await versions()).toEqual(before);
    expect(
      (await put(owner, "/api/instance/approval", { level: "none" }))
        .statusCode,
    ).toBe(204);
    await publishApprovedExpiries(db, settings, checked);
    expect(checked).toHaveBeenCalledOnce();
    expect(
      (await put(owner, "/api/instance/approval", { level: "four-eyes" }))
        .statusCode,
    ).toBe(204);
    await publishApprovedExpiries(db, settings, () => Promise.resolve(null));
    await publishApprovedExpiries(db, settings, () =>
      Promise.reject(new Error("Unexpected duplicate")),
    );
    const commits = await sql<{
      actor_id: string;
    }>`select actor_id from version_commit where set_id=${row.id}`.execute(db);
    expect(commits.rows).toEqual([{ actor_id: "tool:rule-expiry" }]);
  },
  30000,
);

it("invalidates an approval on a clean rebase that changes reviewed traffic and reopens on an authored edit", async () => {
  const ownerId = randomUUID();
  const owner = await session(ownerId),
    other = await session(randomUUID());
  const draft = await edit(owner, "pending", "Pending rule", "create");
  const path = "/api/change-sets/" + draft.setId;
  const list = (
    await app.inject({ url: "/api/change-sets", cookies: owner })
  ).json<{ token: string }>();
  expect(
    (
      await put(owner, path + "/details", {
        token: list.token,
        description: "Pending rule",
        ticket: "",
      })
    ).statusCode,
  ).toBe(204);
  const decision = (cookies: Cookies, decision: string, revision: number) =>
    app.inject({
      method: "POST",
      url: path + "/decision",
      cookies,
      headers: { origin },
      payload: { decision, revision },
    });
  expect((await decision(owner, "submit", draft.revision)).statusCode).toBe(
    204,
  );
  expect((await decision(other, "approve", draft.revision)).statusCode).toBe(
    204,
  );
  const inbox = async () =>
    (
      await app.inject({ url: "/api/change-sets/reviews", cookies: other })
    ).json<{ id: string; revision: number; state: string }[]>();
  expect(await inbox()).toMatchObject([{ state: "approved" }]);
  expect(
    (await put(other, "/api/instance/approval", { level: "none" })).statusCode,
  ).toBe(204);
  const remote = await edit(
    other,
    "independent",
    "Independent rule",
    "create",
    { action: "allow", destination: [zone.id] },
  );
  const published = await post(replica, other, remote);
  expect(published.statusCode, published.body).toBe(201);
  expect(
    (await put(other, "/api/instance/approval", { level: "four-eyes" }))
      .statusCode,
  ).toBe(204);
  const rebased = (await inbox())[0];
  if (!rebased) throw new Error("Missing rebased Change set");
  expect(rebased).toMatchObject({ id: draft.setId, state: "submitted" });
  await expect
    .poll(
      async () =>
        (await decision(other, "approve", rebased.revision)).statusCode,
    )
    .toBe(204);
  const changedPreview = await app.inject({
    url: path + "/previews/" + String(rebased.revision),
    cookies: other,
  });
  expect(changedPreview.json()).toMatchObject({
    approvalChanges: [{ scope: "zone:" + zone.id, revision: draft.revision }],
  });
  expect(await inbox()).toMatchObject([{ state: "approved" }]);
  const backup = await session(randomUUID());
  expect((await decision(backup, "approve", rebased.revision)).statusCode).toBe(
    204,
  );
  expect((await decision(other, "withdraw", rebased.revision)).statusCode).toBe(
    204,
  );
  expect(await inbox()).toMatchObject([{ state: "approved" }]);
  const rejected = await app.inject({
    url: path + "/decision",
    method: "POST",
    cookies: other,
    headers: { origin },
    payload: {
      decision: "reject",
      revision: rebased.revision,
      comment: "Verify the destination before release.",
    },
  });
  expect(rejected.statusCode, rejected.body).toBe(204);
  const rejectedInbox = async (cookies: Cookies) => {
    const response = await app.inject({ url: "/api/me/inbox", cookies });
    expect(response.statusCode).toBe(200);
    return response.json<unknown[]>();
  };
  expect(await rejectedInbox(owner)).toEqual([
    {
      id: draft.setId,
      revision: rebased.revision,
      kind: "rejection",
      reason: "Verify the destination before release.",
    },
  ]);
  expect(await rejectedInbox(other)).toEqual([]);
  const group = randomUUID();
  for (const [kind, principalId, role] of [
    ["group", group, "editor"],
    ["user", ownerId, "viewer"],
  ] as const) {
    expect(
      (
        await put(other, "/api/access/assignments", {
          kind,
          principalId,
          scope: "instance",
          role,
        })
      ).statusCode,
    ).toBe(204);
  }
  const narrowAuthor = await session(ownerId, false, [group]);
  expect(await rejectedInbox(narrowAuthor)).toEqual(await rejectedInbox(owner));
  await session(ownerId, false, []);
  expect(await rejectedInbox(narrowAuthor)).toEqual([]);
  const narrowPreview = await app.inject({
    url: "/api/change-sets/current/preview",
    cookies: narrowAuthor,
  });
  expect(narrowPreview.json()).not.toHaveProperty("rejection");
  expect(await inbox()).toEqual([]);
  expect(
    (
      await app.inject({
        url: "/api/change-sets/current/preview",
        cookies: owner,
      })
    ).json(),
  ).toMatchObject({ rejection: "Verify the destination before release." });
  expect((await decision(owner, "submit", rebased.revision)).statusCode).toBe(
    204,
  );
  expect(await rejectedInbox(owner)).toEqual([]);
  expect(await inbox()).toMatchObject([{ state: "submitted" }]);
  expect((await decision(other, "approve", rebased.revision)).statusCode).toBe(
    204,
  );
  await edit(owner, "pending", "Authored edit", "edit");
  expect(await inbox()).toEqual([]);
}, 30000);

it("audits only the Zones where the author actually approved", async () => {
  const owner = await session(randomUUID());
  await addSecondZone("other", zone.settings.egressPosture, true);
  expect(
    (
      await put(owner, "/api/access/approval-level", {
        scope: "zone:other",
        level: "approver",
      })
    ).statusCode,
  ).toBe(204);
  const draft = await edit(owner, "mixed-review", "Mixed review", "create");
  const path = "/api/change-sets/" + draft.setId;
  const list = (
    await app.inject({ url: "/api/change-sets", cookies: owner })
  ).json<{ token: string }>();
  expect(
    (
      await put(owner, path + "/details", {
        token: list.token,
        description: "Mixed review",
        ticket: "",
      })
    ).statusCode,
  ).toBe(204);
  for (const decision of ["submit", "approve"])
    expect(
      (
        await app.inject({
          url: path + "/decision",
          method: "POST",
          cookies: owner,
          headers: { origin },
          payload: { revision: draft.revision, decision },
        })
      ).statusCode,
    ).toBe(204);
  const entries = async (cookies: Cookies) =>
    (await app.inject({ url: "/api/audit-log", cookies }))
      .json<{
        entries: { action: string; scopes: string[]; setId: string }[];
      }>()
      .entries.filter((e) => e.setId === draft.setId && e.action === "approve");
  expect(await entries(owner)).toMatchObject([{ scopes: ["zone:other"] }]);
  for (const scope of ["zone:edge", "zone:other"]) {
    const id = randomUUID(),
      reader = await session(id, false);
    expect(
      (
        await put(owner, "/api/access/assignments", {
          scope,
          kind: "user",
          role: "admin",
          principalId: id,
        })
      ).statusCode,
    ).toBe(204);
    expect(await entries(reader)).toHaveLength(scope === "zone:other" ? 1 : 0);
  }
});
