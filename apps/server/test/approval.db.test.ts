import {
  approvalRequirements,
  missingApprovals,
} from "../../../packages/db/src/approval-review.js";
import { translateDraft, versionWriteState } from "@nsgfw/engine";
import { randomUUID } from "node:crypto";
import {
  loadPreview,
  materializePreview,
  openDatabase,
  submitPreparedExpiries,
  publishApprovedExpiries,
  runRuleExpiry,
} from "@nsgfw/db";
import { expect, it, vi } from "vitest";
import { sql } from "kysely";
import { splitRoleGrants } from "../../../scripts/split-role-grants.ts";
import { configureAlerts } from "./alert-fixture.js";
import {
  address,
  app,
  addSecondZone,
  readyPreview,
  replica,
  workspace,
  db,
  edit,
  envId,
  base,
  tenantId,
  restartServer,
  options,
  origin,
  schema,
  post,
  session,
  zone,
  approvalKey,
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
  const decision = async (cookies: Cookies, decision: string) =>
    app.inject({
      method: "POST",
      url: path + "/decision",
      cookies,
      headers: { origin },
      payload: {
        revision: draft.revision,
        decision,
        ...(decision === "approve" && {
          approvalKey: await approvalKey(cookies, path, draft.revision),
        }),
      },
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
  const rejected = await app.inject({
    method: "POST",
    url: path + "/decision",
    cookies: positive,
    headers: { origin },
    payload: {
      revision: draft.revision,
      decision: "reject",
      comment: "Needs another review",
    },
  });
  expect(rejected.statusCode).toBe(403);
  expect(await state()).toBe("submitted");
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
  await expect
    .poll(
      async () => {
        const { rows } = await sql<{ status: string }>`
          select summary->>'status' as status from change_set_preview
          where set_id=${proposal.id} and revision=${proposal.revision}
        `.execute(db);
        return rows[0]?.status;
      },
      { timeout: 10000 },
    )
    .toBe("ready");
  const checkPolicy = vi.fn(() =>
    Promise.resolve({ blocked: false, findings: [] }),
  );
  await submitPreparedExpiries(db, tenantId, checkPolicy, options.paths);
  expect(checkPolicy).toHaveBeenCalled();
  const review = await app.inject({
    url: "/api/change-sets/reviews",
    cookies: owner,
  });
  expect(review.statusCode, review.body).toBe(200);
  expect(review.json()).toContainEqual(
    expect.objectContaining({ id: proposal.id, revision: proposal.revision }),
  );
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
  const selection = () =>
    app.inject({ url: "/api/change-sets", cookies: owner });
  const { token } = (await selection()).json<{ token: string }>();
  const otherTab = await app.inject({
    method: "POST",
    url: "/api/change-sets",
    cookies: owner,
    headers: { origin },
    payload: { token },
  });
  expect(otherTab.statusCode, otherTab.body).toBe(204);
  const currentToken = (await selection()).json<{ token: string }>().token;
  expect(currentToken).not.toBe(token);
  for (const [action, payload] of [
    ["take-over-expiry", { token }],
    ["dismiss-expiry", { token, reason: "Older tab" }],
  ] as const) {
    const stale = await app.inject({
      method: "POST",
      url: "/api/change-sets/" + proposal.id + "/" + action,
      cookies: owner,
      headers: { origin },
      payload,
    });
    expect(stale.statusCode, stale.body).toBe(409);
  }
  expect((await selection()).json<{ token: string }>().token).toBe(
    currentToken,
  );
  const dismissal = (reason: string) =>
    app.inject({
      method: "POST",
      url: "/api/change-sets/" + proposal.id + "/dismiss-expiry",
      cookies: owner,
      headers: { origin },
      payload: { reason },
    });
  expect((await dismissal("   ")).statusCode).toBe(422);
  expect((await dismissal("Keep the existing Deny")).statusCode).toBe(204);
  await sweep();
  const history = await app.inject({
    url: "/api/change-sets?all=true",
    cookies: owner,
  });
  expect(history.statusCode, history.body).toBe(200);
  expect(history.json<{ all: unknown[] }>().all).toContainEqual(
    expect.objectContaining({
      id: proposal.id,
      state: "discarded",
      takeOver: null,
      canDismiss: false,
    }),
  );
  const receipts = await sql<{
    reason: string;
  }>`select reason from audit_entry where "setId"=${proposal.id}
    and action='dismissExpiredDeny' and result='success'`.execute(db);
  expect(receipts.rows).toEqual([{ reason: "Keep the existing Deny" }]);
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
    const ruleOwnerId = randomUUID();
    expect(
      (
        await put(owner, "/api/access/assignments", {
          scope: "instance",
          kind: "user",
          role: "viewer",
          principalId: ruleOwnerId,
        })
      ).statusCode,
    ).toBe(204);
    const ruleOwner = await session(ruleOwnerId, false, ["net"]);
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
      .poll(
        async () => {
          const { rows } = await sql<{ status: string }>`
          select p.summary->>'status' as status from rule_expiry_action a
          join change_set s on s.id=a.set_id
          join change_set_preview p on p.set_id=s.id and p.revision=s.revision
          where a.tenant_id=${tenantId} and a.rule_id='temporary-deny'
        `.execute(db);
          return rows[0]?.status;
        },
        { timeout: 10000 },
      )
      .toBe("ready");
    await submitPreparedExpiries(db, tenantId, denied, options.paths);
    expect(denied).toHaveBeenCalled();
    expect(
      (
        await app.inject({ url: "/api/change-sets/reviews", cookies: owner })
      ).json(),
    ).toEqual([]);
    expect(await inbox(owner)).toEqual([
      {
        kind: "expiryNotice",
        id: JSON.stringify(["temporary-deny", "2099-03-15", "held"]),
        ruleId: "temporary-deny",
        expiryDate: "2099-03-15",
        notice: "held",
        reason: "policyDenied",
      },
    ]);
    expect(await inbox(ruleOwner)).toEqual([]);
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
    const approve = async () =>
      app.inject({
        method: "POST",
        url: "/api/change-sets/" + row.id + "/decision",
        cookies: reviewer,
        headers: { origin },
        payload: {
          decision: "approve",
          revision: row.revision,
          approvalKey: await approvalKey(
            reviewer,
            "/api/change-sets/" + row.id,
            row.revision,
          ),
        },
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
        {
          id: row.id,
          kind: "expiryEscalated",
          canTakeOver: true,
          canDismiss: true,
        },
      ]);
      const selectedToken = async () =>
        (await app.inject({ url: "/api/change-sets", cookies: owner })).json<{
          token: string;
        }>().token;
      const action = (
        path: string,
        payload: { token: string; reason?: string },
      ) =>
        app.inject({
          method: "POST",
          url: path,
          cookies: owner,
          headers: { origin },
          payload,
        });
      const path = "/api/change-sets/" + row.id;
      const claim = await action(path + "/take-over-expiry", {
        token: await selectedToken(),
      });
      expect(claim.statusCode, claim.body).toBe(204);
      const token = await selectedToken();
      const sameDraft = "/api/change-sets/" + row.id.toUpperCase();
      const retry = await action(sameDraft + "/take-over-expiry", { token });
      expect(retry.statusCode, retry.body).toBe(204);
      expect(await selectedToken()).toBe(token);
      const dismiss = await action(sameDraft + "/dismiss-expiry", {
        token,
        reason: "Already claimed",
      });
      expect(dismiss.statusCode, dismiss.body).toBe(409);
      const receipts = await sql<{
        action: string;
      }>`select action from audit_entry where "setId"=${row.id}
        and action in ('claimExpiredDeny','dismissExpiredDeny') and result='success'`.execute(
        db,
      );
      expect(receipts.rows).toEqual([{ action: "claimExpiredDeny" }]);
      return;
    }
    await expect.poll(async () => (await approve()).statusCode).toBe(204);
    const commitRow = {
      id: row.id,
      kind: "expiryCommit",
      canTakeOver: true,
      canDismiss: false,
    };
    expect(await inbox(owner)).toEqual(mixed ? [commitRow] : []);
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
        editorGroup = randomUUID(),
        editor = await session(editorId, false);
      expect(
        (
          await put(owner, "/api/access/assignments", {
            scope: "zone:other",
            principalId: editorGroup,
            kind: "group",
            role: "editor",
          })
        ).statusCode,
      ).toBe(204);
      expect(
        (
          await put(owner, "/api/access/assignments", {
            scope: "instance",
            principalId: editorId,
            kind: "user",
            role: "viewer",
          })
        ).statusCode,
      ).toBe(204);
      expect(await inbox(editor)).toEqual([]);
      await session(editorId, false, [editorGroup]);
      expect(await inbox(editor)).toEqual([commitRow]);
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
      expect(await inbox(editor)).toEqual([commitRow]);
      const claim = await takeOver();
      expect(claim.statusCode, claim.body).toBe(200);
      expect((await takeOver()).statusCode).toBe(200);
      // The other editor's old Inbox must not wait for a draft already claimed by this editor.
      await db.transaction().execute(async (holder) => {
        await sql`select id from change_set where id=${row.id} for no key update`.execute(
          holder,
        );
        const olderInbox = await app.inject({
          url: "/api/instance/rule-expiry/" + row.id + "/claim",
          method: "POST",
          headers: { origin },
          cookies: owner,
        });
        expect(olderInbox.statusCode, olderInbox.body).toBe(404);
      });
      const list = async () =>
        (await app.inject({ url: "/api/change-sets", cookies: editor })).json<{
          sets: { id: string; ownerId: string; current: boolean }[];
        }>();
      expect((await list()).sets).toMatchObject([
        { id: row.id, ownerId: editorId, current: true },
        { id: ownDraft.setId, ownerId: editorId, current: false },
      ]);
      const readOnly = await session(editorId, false, []);
      const response = await app.inject({
        url: "/api/change-sets?all=true",
        cookies: readOnly,
      });
      expect(response.statusCode).toBe(200);
      const parked = response.json<{
        token: string;
        sets: { id: string; selectable: boolean }[];
      }>();
      expect(parked.sets).toContainEqual(
        expect.objectContaining({ id: ownDraft.setId, selectable: false }),
      );
      const switchDraft = await app.inject({
        method: "PUT",
        url: "/api/change-sets/" + ownDraft.setId + "/current",
        cookies: readOnly,
        headers: { origin },
        payload: { token: parked.token },
      });
      expect(switchDraft.statusCode).toBe(403);
      await session(editorId, false, [editorGroup]);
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

const heldNotice = (reason: string) => ({
  kind: "expiryNotice",
  id: JSON.stringify(["temporary-deny", "2099-03-15", "held"]),
  ruleId: "temporary-deny",
  expiryDate: "2099-03-15",
  notice: "held",
  reason,
});
async function prepareAfterHold(reason: string) {
  const owner = await session(randomUUID()),
    ruleOwnerId = randomUUID();
  expect(
    (await put(owner, "/api/instance/approval", { level: "none" })).statusCode,
  ).toBe(204);
  expect(
    (
      await put(owner, "/api/access/assignments", {
        scope: "instance",
        kind: "user",
        role: "viewer",
        principalId: ruleOwnerId,
      })
    ).statusCode,
  ).toBe(204);
  const ruleOwner = await session(ruleOwnerId, false);
  await configureAlerts(owner, {
    kind: "email",
    address: "alerts@example.test",
  });
  const draft = await edit(owner, "temporary-deny", "Deny", "create", {
    expiryDate: "2099-03-15",
    owner: { kind: "user", id: ruleOwnerId },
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
  expect(
    (await put(owner, "/api/instance/approval", { level: "four-eyes" }))
      .statusCode,
  ).toBe(204);
  // An earlier sweep held this Rule and expiry date before its Change set existed.
  for (const [audience, recipient] of [
    ["instanceAdmins", tenantId],
    ["user", ruleOwnerId],
  ] as const)
    await sql`insert into rule_expiry_notice(tenant_id,rule_id,expiry_date,kind,audience,recipient_id,reason)
      values(${tenantId},'temporary-deny','2099-03-15','held',${audience},${recipient},${reason})`.execute(
      db,
    );
  expect(await inbox(owner)).toEqual([heldNotice(reason)]);
  expect(await inbox(ruleOwner)).toEqual([heldNotice(reason)]);
  await runRuleExpiry(
    db,
    {
      tenantId,
      paths: options.paths,
      publicOrigin: origin,
      accessContact: options.accessContact,
    },
    new Date("2099-03-16T00:00:00Z"),
  );
  return { owner, ruleOwner };
}

it("hides an earlier translation hold once the tool has prepared the expiry Change set", async () => {
  const { owner, ruleOwner } = await prepareAfterHold("missingTranslation");
  expect(await inbox(owner)).toEqual([]);
  expect(await inbox(ruleOwner)).toEqual([]);
}, 30000);

it("records a later Policy denial over an earlier tool-path hold with its own audit entry and alert", async () => {
  const { owner, ruleOwner } = await prepareAfterHold("closingToolPath");
  await expect
    .poll(
      async () => {
        const { rows } = await sql<{ status: string }>`
          select p.summary->>'status' as status from rule_expiry_action a
          join change_set s on s.id=a.set_id
          join change_set_preview p on p.set_id=s.id and p.revision=s.revision
          where a.tenant_id=${tenantId} and a.rule_id='temporary-deny'
        `.execute(db);
        return rows[0]?.status;
      },
      { timeout: 10000 },
    )
    .toBe("ready");
  const suffix = randomUUID().replaceAll("-", ""),
    apiRole = "expiry_api_" + suffix,
    workerRole = "expiry_worker_" + suffix;
  await sql.raw(await splitRoleGrants(apiRole, workerRole)).execute(db);
  const url = new URL(address);
  url.searchParams.set(
    "options",
    "-c search_path=" + schema + " -c role=" + workerRole,
  );
  const worker = openDatabase(url.href);
  const denied = vi.fn(() => Promise.resolve({ blocked: true, findings: [] }));
  try {
    await sql`grant usage on schema ${sql.id(schema)} to ${sql.id(apiRole)},${sql.id(workerRole)}`.execute(
      db,
    );
    // The installer grants the audit append in grant-audit-runtime.sql.
    await sql`grant select, insert on audit_entry to ${sql.id(workerRole)}`.execute(
      db,
    );
    await sql`grant select, update(delivered) on audit_stdout to ${sql.id(workerRole)}`.execute(
      db,
    );
    await submitPreparedExpiries(worker, tenantId, denied, options.paths);
    await submitPreparedExpiries(worker, tenantId, denied, options.paths);
  } finally {
    await worker.destroy();
    for (const role of [apiRole, workerRole]) {
      await sql`drop owned by ${sql.id(role)}`.execute(db);
      await sql`drop role ${sql.id(role)}`.execute(db);
    }
  }
  expect(denied).toHaveBeenCalledTimes(2);
  expect(await inbox(owner)).toEqual([heldNotice("policyDenied")]);
  expect(await inbox(ruleOwner)).toEqual([]);
  const audit = await sql<{
    result: string;
  }>`select result from audit_entry where action='submit' and subject=(
      select set_id::text from rule_expiry_action where tenant_id=${tenantId} and rule_id='temporary-deny')`.execute(
    db,
  );
  expect(audit.rows).toEqual([{ result: "blocked" }]);
  const alerts = await sql<{
    detail: string;
  }>`select detail from alert_delivery where kind='expiryNotice' and subject='temporary-deny' order by created_at`.execute(
    db,
  );
  expect(alerts.rows).toEqual([
    { detail: "held 2099-03-15 closingToolPath" },
    { detail: "held 2099-03-15 policyDenied" },
  ]);
}, 30000);

it("offers Review for a refreshed submission once the matching Preview is readable", async () => {
  const owner = await session(randomUUID()),
    reviewer = await session(randomUUID());
  const draft = await edit(owner, "pending-review", "Pending review", "create");
  const path = "/api/change-sets/" + draft.setId;
  const list = await app.inject({ url: "/api/change-sets", cookies: owner });
  expect(
    (
      await put(owner, path + "/details", {
        token: list.json<{ token: string }>().token,
        description: "Pending review",
        ticket: "",
      })
    ).statusCode,
  ).toBe(204);
  const submitted = await app.inject({
    method: "POST",
    url: path + "/decision",
    cookies: owner,
    headers: { origin },
    payload: { decision: "submit", revision: draft.revision },
  });
  expect(submitted.statusCode, submitted.body).toBe(204);
  // Pause the real Preview worker between the revision change and artifact creation.
  await db.transaction().execute(async (trx) => {
    await sql`select set_config('nsgfw.refresh_review','yes',true)`.execute(
      trx,
    );
    await sql`update change_set set revision=revision+1 where id=${draft.setId}`.execute(
      trx,
    );
    await sql`update preview_request set due_at=clock_timestamp()+interval '1 hour' where set_id=${draft.setId}`.execute(
      trx,
    );
  });
  const revision = draft.revision + 1;
  const inbox = async () =>
    (
      await app.inject({ url: "/api/change-sets/reviews", cookies: reviewer })
    ).json<unknown[]>();
  const detail = () =>
    app.inject({
      url: path + "/previews/" + String(revision),
      cookies: reviewer,
    });
  expect(await inbox()).toMatchObject([
    { id: draft.setId, revision, state: "submitted", canReview: false },
  ]);
  expect((await detail()).statusCode).toBe(404);
  await sql`update preview_request set due_at=clock_timestamp() where set_id=${draft.setId}`.execute(
    db,
  );
  await readyPreview(owner);
  expect(await inbox()).toMatchObject([
    { id: draft.setId, revision, canReview: true },
  ]);
  expect((await detail()).statusCode).toBe(200);
}, 30000);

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
  const decision = async (
    cookies: Cookies,
    decision: string,
    revision: number,
  ) =>
    app.inject({
      method: "POST",
      url: path + "/decision",
      cookies,
      headers: { origin },
      payload: {
        decision,
        revision,
        ...(decision === "approve" && {
          approvalKey: await approvalKey(cookies, path, revision),
        }),
      },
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
    .poll(() => approvalKey(other, path, rebased.revision), { timeout: 6000 })
    .toEqual(expect.any(String));
  const approved = await decision(other, "approve", rebased.revision);
  expect(approved.statusCode, approved.body).toBe(204);
  const changedPreview = await app.inject({
    url: path + "/previews/" + String(rebased.revision),
    cookies: other,
  });
  const changes = changedPreview.json<{
    approvalChanges: {
      scope: string;
      revision: number;
      beforeRules: unknown[];
      afterRules: unknown[];
    }[];
  }>();
  const changed = changes.approvalChanges.find(
    (c) => c.scope === "zone:" + zone.id && c.revision === draft.revision,
  );
  expect(changed).toBeDefined();
  expect(changed?.afterRules).not.toEqual(changed?.beforeRules);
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
          payload: {
            revision: draft.revision,
            decision,
            ...(decision === "approve" && {
              approvalKey: await approvalKey(owner, path, draft.revision),
            }),
          },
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
    const preview = () =>
      app.inject({
        url: path + "/previews/" + String(draft.revision),
        cookies: reader,
      });
    const view = (await preview()).json<{
      artifact: object;
      approvalKey: string;
      approvalChanges?: { scope: string }[];
    }>();
    expect((view.approvalChanges ?? []).map((c) => c.scope)).toEqual(
      scope === "zone:other" ? ["zone:other"] : [],
    );
    const decide = (approvalKey?: string) =>
      app.inject({
        method: "POST",
        url: path + "/decision",
        cookies: reader,
        headers: { origin },
        payload: { revision: draft.revision, decision: "approve", approvalKey },
      });
    if (scope === "zone:edge") {
      const details = (
        await app.inject({ url: "/api/change-sets", cookies: owner })
      ).json<{ token: string }>();
      expect(
        (
          await put(owner, path + "/details", {
            token: details.token,
            description: "Revised review",
            ticket: "OPS-1",
          })
        ).statusCode,
      ).toBe(204);
      expect((await decide(view.approvalKey)).statusCode).toBe(409);
      expect((await decide()).statusCode).toBe(409);
    }
    const shown = (await preview()).json<{
      artifact: object;
      approvalKey: string;
    }>();
    expect((await decide(shown.approvalKey)).statusCode).toBe(204);
    const stored = await sql<{
      result: object;
    }>`select p.result from approved_preview p join change_set_approval a
      on (a.set_id,a.revision,a.preview_digest)=(p.set_id,p.revision,p.digest) where a.set_id=${draft.setId} and a.approver_id=${id}`.execute(
      db,
    );
    expect(stored.rows).toEqual([{ result: shown.artifact }]);
  }
}, 30000);

it("retains the unaffected Zone's Approval through a clean Rebase", async () => {
  const owner = await session(randomUUID()),
    reviewer = await session(randomUUID());
  await addSecondZone("other", zone.settings.egressPosture, true);
  const draft = await edit(owner, "both", "Both Zones", "create");
  const path = "/api/change-sets/" + draft.setId;
  const { token } = (
    await app.inject({ url: "/api/change-sets", cookies: owner })
  ).json<{ token: string }>();
  await put(owner, path + "/details", {
    token,
    description: "Reviewed policy",
    ticket: "",
  });
  for (const [cookies, decision] of [
    [owner, "submit"],
    [reviewer, "approve"],
  ] as const)
    expect(
      (
        await app.inject({
          method: "POST",
          url: path + "/decision",
          cookies,
          headers: { origin },
          payload: {
            revision: draft.revision,
            decision,
            ...(decision === "approve" && {
              approvalKey: await approvalKey(cookies, path, draft.revision),
            }),
          },
        })
      ).statusCode,
    ).toBe(204);
  // Exercise the publication comparison with compiler-generated identities and
  // numeric priority gaps changed on every NSG, preserving first-match order.
  const source = await loadPreview(
    db,
    { set_id: draft.setId, revision: draft.revision },
    options.paths,
  );
  if (!source) throw Error("Missing reviewed source");
  const input = materializePreview(source),
    translation = translateDraft(input);
  const renamed = structuredClone(translation);
  for (const nsg of renamed.snapshot.nsgs)
    for (const direction of ["inbound", "outbound"] as const) {
      nsg[direction].forEach((r, index) => {
        r.name = "renamed-" + direction + "-" + String(index);
        r.priority += 1;
      });
    }
  const required = await approvalRequirements(db, tenantId, input, renamed);
  expect(
    await missingApprovals(db, tenantId, draft.setId, draft.revision, required),
  ).toEqual([]);
  await put(reviewer, "/api/instance/approval", { level: "none" });
  const remote = await edit(reviewer, "edge-only", "Edge only", "create", {
    source: [zone.id],
    destination: [zone.id],
    action: "allow",
  });
  expect((await post(replica, reviewer, remote)).statusCode).toBe(201);
  await put(reviewer, "/api/instance/approval", { level: "four-eyes" });
  const inbox = (
    await app.inject({ url: "/api/change-sets/reviews", cookies: reviewer })
  ).json<
    {
      id: string;
      state: string;
      scopes: {
        scope: string;
        missing: boolean;
        approvals: { revision: number }[];
      }[];
    }[]
  >();
  const row = inbox.find((x) => x.id === draft.setId);
  expect(row?.state).toBe("submitted");
  expect(row?.scopes.find((x) => x.scope === "zone:other")).toMatchObject({
    missing: false,
    approvals: [{ revision: draft.revision }],
  });
  expect(row?.scopes.find((x) => x.scope === "zone:edge")).toMatchObject({
    missing: true,
    approvals: [],
  });
}, 30000);

const call = (
  who: Cookies,
  url: string,
  payload?: object,
  method: "GET" | "POST" | "PUT" = payload ? "POST" : "GET",
) =>
  app.inject({
    cookies: who,
    url,
    method,
    headers: { origin },
    ...(payload && { payload }),
  });
async function submit(
  owner: Cookies,
  draft: { setId: string; revision: number },
) {
  const path = "/api/change-sets/" + draft.setId;
  const token = (await call(owner, "/api/change-sets")).json<{
    token: string;
  }>().token;
  expect(
    (
      await call(
        owner,
        path + "/details",
        { token, description: "Originally reviewed", ticket: "A" },
        "PUT",
      )
    ).statusCode,
  ).toBe(204);
  expect(
    (
      await call(owner, path + "/decision", {
        decision: "submit",
        revision: draft.revision,
      })
    ).statusCode,
  ).toBe(204);
  return path;
}
it("blocked rebased preview invalidates Approval", async () => {
  const owner = await session(randomUUID()),
    reviewer = await session(randomUUID());
  const draft = await edit(owner, "pending", "Pending", "create"),
    path = await submit(owner, draft);
  const displayed = await approvalKey(reviewer, path, draft.revision);
  expect(
    (
      await call(reviewer, path + "/decision", {
        decision: "approve",
        revision: draft.revision,
        approvalKey: displayed,
      })
    ).statusCode,
  ).toBe(204);
  await db.deleteFrom("deployed_state").execute();
  const folder = (
    await call(reviewer, "/api/folders/actions", {
      action: "create",
      name: "Layout",
      token: (await workspace(reviewer)).token,
    })
  ).json<{ changeSet: { id: string; revision: number }; token: string }>();
  await readyPreview(reviewer);
  const published = await post(app, reviewer, {
    setId: folder.changeSet.id,
    revision: folder.changeSet.revision,
    token: folder.token,
    description: "Folder",
  });
  expect(published.statusCode, published.body).toBe(201);
  const rebased = await db
    .selectFrom("change_set")
    .select("revision")
    .where("id", "=", draft.setId)
    .executeTakeFirstOrThrow();
  expect(rebased.revision).toBeGreaterThan(draft.revision);
  const poll = async () =>
    (await call(owner, "/api/change-sets/current/preview")).json<{
      setId: string;
      revision: number;
      summary: { status: string; reason?: string } | null;
    }>();
  await expect.poll(poll, { timeout: 10000 }).toMatchObject({
    setId: draft.setId,
    revision: rebased.revision,
    summary: { status: "blocked", reason: "missingDeployedState" },
  });
  const inbox = (await call(reviewer, "/api/change-sets/reviews")).json<
    { id: string; state: string }[]
  >();
  expect(inbox.find((e) => e.id === draft.setId)?.state).toBe("submitted");
  expect(
    (
      await sql`select from change_set_approval where set_id=${draft.setId} and invalidated_at is null`.execute(
        db,
      )
    ).rows,
  ).toHaveLength(0);
}, 30000);

it("scope expansion at the same revision requires a new read before approving another zone", async () => {
  const owner = await session(randomUUID()),
    id = randomUUID(),
    reviewer = await session(id, false);
  await addSecondZone("other", "strict", true);
  const grant = async (scope: string) => {
    expect(
      (
        await call(
          owner,
          "/api/access/assignments",
          { scope, principalId: id, kind: "user", role: "approver" },
          "PUT",
        )
      ).statusCode,
    ).toBe(204);
  };
  await grant("zone:edge");
  const draft = await edit(owner, "pending", "Pending", "create"),
    path = await submit(owner, draft);
  const seen = (
    await call(reviewer, path + "/previews/" + String(draft.revision))
  ).json<{
    approvalKey: string;
    artifact: { preview: { affectedZoneIds: string[] } };
  }>();
  await grant("zone:other");
  expect(
    (
      await call(reviewer, path + "/decision", {
        decision: "approve",
        revision: draft.revision,
        approvalKey: seen.approvalKey,
      })
    ).statusCode,
  ).toBe(409);
  const response = await call(reviewer, path + "/decision", {
    decision: "approve",
    revision: draft.revision,
  });
  const rows = (
    await sql`select scope from change_set_approval where set_id=${draft.setId} order by scope`.execute(
      db,
    )
  ).rows;
  expect(seen.artifact.preview.affectedZoneIds).toEqual(["edge"]);
  expect(rows).toEqual([]);
  expect(response.statusCode).toBe(409);
});

it("denies Reject from a loaded Inbox after the principal loses the approver group", async () => {
  const owner = await session(randomUUID());
  const principalId = randomUUID();
  const group = randomUUID();
  for (const assignment of [
    { kind: "user", principalId, role: "viewer" },
    { kind: "group", principalId: group, role: "approver" },
  ]) {
    expect(
      (
        await put(owner, "/api/access/assignments", {
          ...assignment,
          scope: "instance",
        })
      ).statusCode,
    ).toBe(204);
  }
  const reviewer = await session(principalId, false, [group]);
  const draft = await edit(owner, "review", "Rule requiring review", "create");
  const path = "/api/change-sets/" + draft.setId;
  const list = (
    await app.inject({ url: "/api/change-sets", cookies: owner })
  ).json<{ token: string }>();
  expect(
    (
      await put(owner, path + "/details", {
        token: list.token,
        description: "Review the Rule",
        ticket: "",
      })
    ).statusCode,
  ).toBe(204);

  const decision = (cookies: Cookies, value: "submit" | "reject") =>
    app.inject({
      method: "POST",
      url: path + "/decision",
      headers: { origin },
      cookies,
      payload: {
        decision: value,
        revision: draft.revision,
        ...(value === "reject" && { comment: "Check the affected Zone." }),
      },
    });
  expect((await decision(owner, "submit")).statusCode).toBe(204);
  expect(await inbox(reviewer)).toContainEqual({
    id: draft.setId,
    revision: draft.revision,
    kind: "approval",
  });

  const reviewState = async () => ({
    submission: (
      await sql`select * from change_set_submission where set_id=${draft.setId}`.execute(
        db,
      )
    ).rows,
    approvals: (
      await sql`select * from change_set_approval where set_id=${draft.setId} order by scope,approver_id`.execute(
        db,
      )
    ).rows,
  });
  const before = await reviewState();
  expect(before.submission).toHaveLength(1);
  await session(principalId, false, []);
  expect(await inbox(reviewer)).toEqual([]);
  const denied = await decision(reviewer, "reject");
  expect(await reviewState()).toEqual(before);
  expect(await inbox(owner)).not.toContainEqual(
    expect.objectContaining({ kind: "rejection" }),
  );
  expect(denied.statusCode, denied.body).toBe(403);

  await session(principalId, false, [group]);
  expect(await inbox(reviewer)).toContainEqual(
    expect.objectContaining({ id: draft.setId, kind: "approval" }),
  );
  expect((await decision(reviewer, "reject")).statusCode).toBe(204);
  expect(await inbox(owner)).toContainEqual(
    expect.objectContaining({
      id: draft.setId,
      kind: "rejection",
      reason: "Check the affected Zone.",
    }),
  );
}, 30000);
