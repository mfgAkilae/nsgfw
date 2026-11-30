import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { sql } from "kysely";
import {
  app,
  addSecondZone,
  approvalKey,
  db,
  edit,
  expireWhileBlocked,
  options,
  origin,
  post as regularPost,
  restartServer,
  session,
  tenantId,
  zone,
  type Cookies,
} from "./publication-fixture.js";
import { policyGate } from "../src/policy-precheck.js";
import {
  waivedPolicyKeys,
  runArmDeployment,
  submitPreparedExpiries,
  publishApprovedExpiries,
} from "@nsgfw/db";

const post: typeof regularPost = (server, cookies, payload) =>
  payload.emergency
    ? server.inject({
        url: "/api/versions/emergency",
        method: "POST",
        headers: { origin },
        cookies,
        payload,
      })
    : regularPost(server, cookies, payload);
async function rejectEmergency(
  scenario: "current" | "later" | "parallel" | "conflict",
) {
  const owner = randomUUID(),
    admin = await session(owner),
    reviewer = await session(randomUUID());
  const draft = await edit(admin, "emergency", "Stop outage", "create");
  const finding = {
    resourceId: zone.managedNsgId,
    assignmentId: "local-test",
    displayName: "Restricted NSG",
    effect: "deny",
    ruleName: null,
    reason: "Local policy",
  };
  let findings = [finding];
  const stage1 = vi.fn(() => Promise.resolve("Live quota exceeded"));
  await restartServer("app", {
    commitPrecheck: stage1,
    checkPlannedPolicies: () => Promise.resolve({ blocked: true, findings }),
  });
  const preview = () =>
    app.inject({
      method: "POST",
      url: `/api/change-sets/${draft.setId}/previews/${String(draft.revision)}/emergency`,
      headers: { origin },
      cookies: admin,
    });
  const before = await preview();
  expect(before.statusCode, before.body).toBe(200);
  const {
    reviewKey,
    blockingKeys: [key],
  } = before.json<{ reviewKey: string; blockingKeys: [string] }>();
  const request = {
    ...draft,
    emergency: {
      reason: "Restore access",
      reviewKey,
      waivers: { [key]: "Allow this NSG write" },
    },
  };
  expect(
    (
      await post(app, admin, {
        ...request,
        emergency: { ...request.emergency, reason: " " },
      })
    ).statusCode,
  ).toBe(400);
  expect(
    (
      await post(app, admin, {
        ...request,
        emergency: { ...request.emergency, waivers: {} },
      })
    ).statusCode,
  ).toBe(409);
  // The three publication routes have mutually exclusive request contracts.
  for (const url of [
    "/api/versions",
    "/api/versions/schedule",
    "/api/versions/emergency",
  ]) {
    const misplaced = await app.inject({
      url,
      method: "POST",
      headers: { origin },
      cookies: admin,
      payload: {
        ...request,
        schedule: { at: new Date(Date.now() + 3600000).toISOString() },
      },
    });
    expect(misplaced.statusCode, url).toBe(400);
  }
  findings = [{ ...finding, assignmentId: "changed" }];
  expect((await post(app, admin, request)).statusCode).toBe(409);
  findings = [finding];
  expect((await post(app, admin, draft)).statusCode).toBe(403);
  await sql`update auth_session set auth_time=clock_timestamp()-interval '16 minutes' where object_id=${owner}`.execute(
    db,
  );
  expect((await post(app, admin, request)).statusCode).toBe(428);
  const fresh = await session(owner);
  const publication = await post(app, fresh, request);
  expect(publication.statusCode, publication.body).toBe(201);
  expect(stage1).not.toHaveBeenCalled();
  const { number } = publication.json<{ number: number }>();
  const gate = policyGate(
    () => Promise.resolve({ blocked: true, findings }),
    (v, f) => waivedPolicyKeys(db, v, f),
  );
  const context = {
    stage: "deployment",
    version: number,
    environmentId: zone.environmentId,
  } as const;
  expect(await gate([], context)).toBeNull();
  findings = [{ ...finding, assignmentId: "changed" }];
  expect(await gate([], context)).toBeTruthy();
  const stage2 = vi.fn(gate);
  const write = vi.fn(() =>
    Promise.reject(new Error("Stage 2 allowed a denied write")),
  );
  const sweep = () =>
    runArmDeployment(
      db,
      tenantId,
      zone.environmentId,
      write,
      () => Promise.resolve({ status: "confirmed" }),
      stage2,
    );
  await sweep();
  expect(stage2).toHaveBeenCalledOnce();
  expect(write).not.toHaveBeenCalled();
  expect(
    (
      await sql<{
        status: string;
        error: string;
      }>`select status,error from arm_deployment where environment_id=${zone.environmentId} and version=${number}`.execute(
        db,
      )
    ).rows,
  ).toEqual([
    { status: "failed", error: "Azure Policy denies a planned write." },
  ]);
  const retry = await app.inject({
    url: `/api/deployments/${zone.environmentId}/${String(number)}/retry`,
    method: "POST",
    headers: { origin },
    cookies: fresh,
  });
  expect(retry.statusCode, retry.body).toBe(202);
  await sweep();
  expect(stage2).toHaveBeenCalledTimes(2);
  expect(write).not.toHaveBeenCalled();
  expect((await post(app, fresh, request)).statusCode).toBe(200);
  expect((await post(app, fresh, draft)).statusCode).toBe(409);
  const inbox = async (cookies: Cookies) =>
    (
      await app.inject({ url: "/api/versions/emergency-reviews", cookies })
    ).json<{ reviewKey: string; approvable: string[]; version: number }[]>();
  const [author] = await inbox(fresh);
  const [row] = await inbox(reviewer);
  if (!author || !row) throw new Error("Expected two post-commit reviews");
  expect(author.approvable).toEqual([]);
  const decide = (
    cookies: Cookies,
    decision: string,
    comment: string,
    key: string,
  ) =>
    app.inject({
      url: `/api/versions/${String(number)}/emergency-review`,
      method: "POST",
      headers: { origin },
      cookies,
      payload: { decision, comment, reviewKey: key },
    });
  expect(
    (await decide(fresh, "approve", "", author.reviewKey)).statusCode,
  ).toBe(403);
  expect((await decide(reviewer, "reject", "", row.reviewKey)).statusCode).toBe(
    409,
  );
  const reject = () =>
    decide(reviewer, "reject", "Undo this exception", row.reviewKey);
  let head = number;
  let rejected;
  if (scenario === "current") {
    rejected = await reject();
  } else {
    await restartServer("app", {});
    const publisher = await session(randomUUID());
    const next = await edit(
      publisher,
      scenario === "conflict" ? "emergency" : "independent",
      "Later rule",
      scenario === "conflict" ? "edit" : "create",
    );
    const path = `/api/change-sets/${next.setId}`;
    const list = (
      await app.inject({ url: "/api/change-sets", cookies: publisher })
    ).json<{ token: string }>();
    const details = await app.inject({
      url: path + "/details",
      method: "PUT",
      cookies: publisher,
      headers: { origin },
      payload: {
        token: list.token,
        description: next.description,
        ticket: next.ticket,
      },
    });
    expect(details.statusCode, details.body).toBe(204);
    const decision = async (
      cookies: Cookies,
      decision: "submit" | "approve",
    ) => {
      const response = await app.inject({
        url: path + "/decision",
        method: "POST",
        headers: { origin },
        cookies,
        payload: {
          decision,
          revision: next.revision,
          ...(decision === "approve" && {
            approvalKey: await approvalKey(cookies, path, next.revision),
          }),
        },
      });
      expect(response.statusCode, response.body).toBe(204);
    };
    await decision(publisher, "submit");
    await decision(reviewer, "approve");
    const { token } = (
      await app.inject({
        url: "/api/change-sets/current/preview",
        cookies: publisher,
      })
    ).json<{ token: string }>();
    const publish = () => regularPost(app, publisher, { ...next, token });
    const waitingFor = (key: number, blocker: number) =>
      vi.waitFor(
        async () => {
          const {
            rows: [waiter],
          } = await sql<{ pid: number }>`
          select pid from pg_locks where locktype='advisory'
          and classid=1314080582 and objid=${key} and not granted
          and ${blocker}::int = any(pg_blocking_pids(pid))`.execute(db);
          if (!waiter)
            throw new Error(
              `Waiting for Lock ${String(key)} held by PID ${String(blocker)}`,
            );
          return waiter.pid;
        },
        { timeout: 10000 },
      );
    if (scenario === "parallel") {
      let publication: ReturnType<typeof publish> | undefined;
      let rejection: ReturnType<typeof reject> | undefined;
      await db.transaction().execute(async (trx) => {
        const {
          rows: [holder],
        } = await sql<{ pid: number }>`
          select pg_backend_pid() as pid, pg_advisory_xact_lock(1314080582,69)`.execute(
          trx,
        );
        if (!holder) throw new Error("Missing Publication Lock holder");
        publication = publish();
        const publisherPid = await waitingFor(69, holder.pid);
        rejection = reject();
        await waitingFor(66, publisherPid);
      });
      const response = await publication;
      expect(response?.statusCode, response?.body).toBe(201);
      rejected = await rejection;
      if (!rejected) throw new Error("Missing rejection response");
    } else {
      const response = await publish();
      expect(response.statusCode, response.body).toBe(201);
      rejected = await reject();
    }
    head++;
  }
  expect(rejected.statusCode, rejected.body).toBe(200);
  expect(
    (
      await decide(reviewer, "reject", "Undo this exception", row.reviewKey)
    ).json(),
  ).toEqual(rejected.json());
  expect(
    (await decide(reviewer, "approve", "", row.reviewKey)).statusCode,
  ).toBe(409);
  const id = rejected.json<{ revertId: string }>().revertId;
  expect(
    await db
      .selectFrom("change_set")
      .select(["id", "base_version", "history_version", "owner_id"])
      .where("history_action", "=", "revert")
      .execute(),
  ).toEqual([
    {
      id,
      base_version: head,
      history_version: number,
      owner_id: owner,
    },
  ]);
  const { rows: conflicts } = await sql<{
    kind: string;
    entity_id: string;
    base_version: number;
    theirs_version: number;
  }>`select kind,entity_id,base_version,theirs_version from rebase_conflict
    where set_id=${id} and resolved_revision is null`.execute(db);
  if (scenario === "conflict") {
    expect(conflicts).toEqual([
      {
        kind: "rule",
        entity_id: "emergency",
        base_version: number,
        theirs_version: head,
      },
    ]);
    await submitPreparedExpiries(db, tenantId, () =>
      Promise.resolve({ blocked: false, findings: [] }),
    );
    expect(
      (
        await app.inject({ url: "/api/change-sets/reviews", cookies: reviewer })
      ).json(),
    ).toEqual([]);
    const personalInbox = async () => {
      const response = await app.inject({
        url: "/api/me/inbox",
        cookies: reviewer,
      });
      expect(response.statusCode, response.body).toBe(200);
      return response.json<{ id: string }[]>();
    };
    expect((await personalInbox()).filter((row) => row.id === id)).toEqual([
      { id, kind: "toolEscalated", producer: "emergencyRevert" },
    ]);
    const landscape = await app.inject({
      url: "/api/change-sets?all=true",
      cookies: reviewer,
    });
    expect(landscape.statusCode, landscape.body).toBe(200);
    const { token, all } = landscape.json<{ token: string; all: unknown[] }>();
    expect(all).toContainEqual(
      expect.objectContaining({
        id,
        state: "conflict",
        canDismiss: true,
        takeOver: "managed",
      }),
    );
    const dismissed = await app.inject({
      method: "POST",
      url: "/api/change-sets/" + id + "/dismiss",
      cookies: reviewer,
      headers: { origin },
      payload: { token, reason: "Reviewed Revert conflict" },
    });
    expect(dismissed.statusCode, dismissed.body).toBe(204);
    expect((await personalInbox()).filter((row) => row.id === id)).toEqual([]);
    expect(
      (
        await db
          .selectFrom("change_set")
          .select("discarded")
          .where("id", "=", id)
          .executeTakeFirstOrThrow()
      ).discarded,
    ).toBe(true);
    return;
  }
  expect(conflicts).toEqual([]);
  await expect
    .poll(
      async () =>
        (
          await sql<{
            status: string;
          }>`select summary->>'status' as status from change_set_preview where set_id=${id} order by revision desc limit 1`.execute(
            db,
          )
        ).rows[0]?.status,
      { timeout: 10000 },
    )
    .toBe("ready");
  expect(await inbox(reviewer)).toEqual([]);
  expect(
    (
      await sql`select from audit_entry where kind in ('changeSets','commits','approvals','emergencyCommits') and action in ('emergencyCommit','waivePolicyFinding','rejectEmergencyCommit','revertCommit')`.execute(
        db,
      )
    ).rows,
  ).toHaveLength(4);
  const review = () =>
    app.inject({ url: "/api/change-sets/reviews", cookies: reviewer });
  await submitPreparedExpiries(db, tenantId, () =>
    Promise.resolve({ blocked: true, findings: [finding] }),
  );
  expect((await review()).json()).toEqual([]);
  await submitPreparedExpiries(db, tenantId, () =>
    Promise.resolve({ blocked: false, findings: [] }),
  );
  const [waiting] = (await review()).json<{ id: string; revision: number }[]>();
  if (!waiting) throw new Error("Expected a Revert to review");
  expect(waiting.id).toBe(id);
  const approve = await app.inject({
    url: `/api/change-sets/${id}/decision`,
    method: "POST",
    headers: { origin },
    cookies: reviewer,
    payload: {
      decision: "approve",
      revision: waiting.revision,
      approvalKey: await approvalKey(
        reviewer,
        "/api/change-sets/" + id,
        waiting.revision,
      ),
    },
  });
  expect(approve.statusCode, approve.body).toBe(204);
  await publishApprovedExpiries(db, options, () => Promise.resolve(null));
  expect(
    (
      await sql<{
        actor: string;
      }>`select actor_id as actor from version_commit where set_id=${id}`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ actor: "tool:emergency-revert" }]);
  expect(
    (
      await sql<{ id: string }>`select id from rule_base_value
    where kind='rule' and end_version is null order by id`.execute(db)
    ).rows,
  ).toEqual(scenario === "current" ? [] : [{ id: "independent" }]);
}

it.each(["current", "later", "parallel", "conflict"] as const)(
  "prepares one regular Revert on rejection with a %s publication",
  rejectEmergency,
  30000,
);

it("checks every missing Zone at render and submit, fences recovery, and accepts scoped post-Approval only once", async () => {
  await addSecondZone("other", zone.settings.egressPosture, true);
  const owner = randomUUID(),
    id = randomUUID(),
    otherId = randomUUID(),
    reviewerGroup = randomUUID();
  const admin = await session(randomUUID()),
    author = await session(owner, false),
    reviewer = await session(id, false, [reviewerGroup]),
    second = await session(otherId, false);
  const grant = async (
    principalId: string,
    scope: string,
    role: string,
    kind = "user",
  ) => {
    const r = await app.inject({
      url: "/api/access/assignments",
      method: "PUT",
      headers: { origin },
      cookies: admin,
      payload: { principalId, scope, role, kind },
    });
    expect(r.statusCode, r.body).toBe(204);
  };
  await grant(owner, "zone:edge", "admin");
  await grant(id, "zone:edge", "viewer");
  await grant(reviewerGroup, "zone:edge", "approver", "group");
  await grant(otherId, "zone:other", "approver");
  const draft = await edit(author, "both", "Repair both", "create");
  const preview = () =>
    app.inject({
      url: `/api/change-sets/${draft.setId}/previews/${String(draft.revision)}/emergency`,
      method: "POST",
      headers: { origin },
      cookies: author,
    });
  expect((await preview()).statusCode).toBe(403);
  await grant(owner, "zone:other", "admin");
  const rendered = await preview();
  expect(rendered.statusCode, rendered.body).toBe(200);
  const req = {
    ...draft,
    emergency: {
      reason: "Urgent",
      waivers: {},
      reviewKey: rendered.json<{ reviewKey: string }>().reviewKey,
    },
  };
  await grant(owner, "zone:other", "approver");
  expect((await post(app, author, req)).statusCode).toBe(403);
  await grant(owner, "zone:other", "admin");
  await sql`update instance_recovery set check_pending=true`.execute(db);
  expect((await post(app, admin, req)).statusCode).toBe(409);
  await sql`update instance_recovery set check_pending=false,checked_at=clock_timestamp()`.execute(
    db,
  );
  const r = await post(app, author, req);
  expect(r.statusCode, r.body).toBe(201);
  const version = r.json<{ number: number }>().number;
  const inbox = async (cookies: Cookies) =>
    (
      await app.inject({ url: "/api/versions/emergency-reviews", cookies })
    ).json<{ scopes: string[]; reviewKey: string }[]>();
  const [row] = await inbox(reviewer);
  if (!row) throw new Error("Expected an open review for edge");
  expect(row.scopes).toEqual(["zone:edge"]);
  const approve = (cookies: Cookies, key: string) =>
    app.inject({
      method: "POST",
      url: `/api/versions/${String(version)}/emergency-review`,
      headers: { origin },
      cookies,
      payload: { decision: "approve", reviewKey: key, comment: "" },
    });
  expect((await approve(second, row.reviewKey)).statusCode).toBe(409);
  await sql`update auth_session set auth_time=null where object_id=${id}`.execute(
    db,
  );
  expect((await approve(reviewer, row.reviewKey)).statusCode).toBe(428);
  const fresh = await session(id, false, []);
  expect((await approve(fresh, row.reviewKey)).statusCode).toBe(403);
  await session(id, false, [reviewerGroup]);
  const visible = await app.inject({ url: "/api/me/inbox", cookies: fresh });
  expect(visible.statusCode, visible.body).toBe(200);
  const pending =
    visible.json<
      { kind: string; review?: { version: number; approvable: string[] } }[]
    >();
  expect(
    pending.find(({ kind }) => kind === "postCommit")?.review,
  ).toMatchObject({
    version,
    approvable: ["zone:edge"],
  });
  expect((await approve(fresh, row.reviewKey)).statusCode).toBe(200);
  expect((await approve(fresh, row.reviewKey)).statusCode).toBe(200);
  expect(await inbox(fresh)).toEqual([]);
  const [remaining] = await inbox(second);
  if (!remaining) throw new Error("Expected an open review for other");
  expect(remaining.scopes).toEqual(["zone:other"]);
  expect((await approve(second, remaining.reviewKey)).statusCode).toBe(200);
  const history = (
    await app.inject({ url: "/api/versions", cookies: fresh })
  ).json<{ emergencyReview?: { scopes: unknown[] } }[]>();
  expect(history[0]?.emergencyReview?.scopes).toEqual([
    { scope: "zone:edge", decision: "approve", actor: id },
  ]);
  await grant(id, "zone:other", "approver");
  await grant(id, "zone:edge", "viewer");
  await session(id, false, []);
  expect((await approve(fresh, row.reviewKey)).statusCode).toBe(403);
  expect(
    (
      await sql`select from audit_entry where action='approveEmergencyCommit'`.execute(
        db,
      )
    ).rows,
  ).toHaveLength(2);
}, 30000);

it("keeps an already approved Zone outside the emergency admin's visible Scope and fences a concurrent withdrawal", async () => {
  await addSecondZone("other", zone.settings.egressPosture, true);
  const root = await session(randomUUID());
  const ownerId = randomUUID(),
    otherId = randomUUID();
  const author = await session(ownerId, false),
    other = await session(otherId, false);
  for (const [id, scope, role] of [
    [ownerId, "zone:edge", "admin"],
    [otherId, "zone:other", "approver"],
  ]) {
    const grant = await app.inject({
      method: "PUT",
      url: "/api/access/assignments",
      cookies: root,
      headers: { origin },
      payload: { principalId: id, scope, role, kind: "user" },
    });
    expect(grant.statusCode, grant.body).toBe(204);
  }
  const draft = await edit(
    author,
    "mixed-emergency",
    "Mixed emergency",
    "create",
  );
  const path = "/api/change-sets/" + draft.setId;
  const list = (
    await app.inject({ url: "/api/change-sets", cookies: author })
  ).json<{ token: string }>();
  expect(
    (
      await app.inject({
        url: path + "/details",
        method: "PUT",
        cookies: author,
        headers: { origin },
        payload: {
          token: list.token,
          description: "Mixed emergency",
          ticket: "",
        },
      })
    ).statusCode,
  ).toBe(204);
  const decide = async (cookies: Cookies, decision: string) =>
    app.inject({
      url: path + "/decision",
      method: "POST",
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
  expect((await decide(author, "submit")).statusCode).toBe(204);
  expect((await decide(other, "approve")).statusCode).toBe(204);
  let withdraw = false;
  await restartServer("app", {
    checkPlannedPolicies: async (writes) => {
      if (withdraw) {
        withdraw = false;
        expect((await decide(other, "withdraw")).statusCode).toBe(204);
      }
      return {
        blocked: false,
        findings: writes.map((w) => ({
          resourceId: w.resourceId,
          effect: "audit",
          assignmentId: "private-assignment",
          displayName: "private name",
          reason: "private details",
          ruleName: null,
        })),
      };
    },
  });
  const rendered = await app.inject({
    method: "POST",
    url: path + `/previews/${String(draft.revision)}/emergency`,
    cookies: author,
    headers: { origin },
  });
  expect(rendered.statusCode, rendered.body).toBe(200);
  expect(rendered.body).not.toContain(zone.managedNsgId + "-b");
  expect(rendered.body).not.toContain("private-assignment");
  const current = (
    await app.inject({
      url: "/api/change-sets/current/preview",
      cookies: author,
    })
  ).json<{ token: string }>();
  const req = {
    ...draft,
    ...{ token: current.token },
    emergency: {
      reason: "Urgent",
      waivers: {},
      reviewKey: rendered.json<{ reviewKey: string }>().reviewKey,
    },
  };
  withdraw = true;
  expect((await post(app, author, req)).statusCode).toBe(403);
  expect(
    (await sql`select from emergency_commit`.execute(db)).rows,
  ).toHaveLength(0);
}, 30000);

const expiryCases = (["session", "membership"] as const).flatMap((expiry) =>
  (["Reject row", "Receipt row", "Revert preparation"] as const).map(
    (stage) => ({ expiry, stage }),
  ),
);

it.each(expiryCases)(
  "denies Emergency afterwards when $expiry expires during $stage",
  async ({ expiry, stage }) => {
    const admin = await session(randomUUID());
    const id = randomUUID();
    const group = randomUUID();
    await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by)
      values(${tenantId},'zone:edge','group',${group},'approver','fixture')`.execute(
      db,
    );
    const reviewer = await session(id, false, [group]);
    const draft = await edit(admin, "urgent", "Restore access", "create");
    const render = await app.inject({
      url: `/api/change-sets/${draft.setId}/previews/${String(draft.revision)}/emergency`,
      method: "POST",
      headers: { origin },
      cookies: admin,
    });
    expect(render.statusCode, render.body).toBe(200);
    const publication = await post(app, admin, {
      ...draft,
      emergency: {
        reason: "Urgent restoration",
        waivers: {},
        reviewKey: render.json<{ reviewKey: string }>().reviewKey,
      },
    });
    expect(publication.statusCode, publication.body).toBe(201);
    const { number } = publication.json<{ number: number }>();
    const inbox = await app.inject({
      url: "/api/versions/emergency-reviews",
      cookies: reviewer,
    });
    expect(inbox.statusCode, inbox.body).toBe(200);
    const [review] =
      inbox.json<{ version: number; reviewKey: string; scopes: string[] }[]>();
    expect(review).toMatchObject({ version: number, scopes: ["zone:edge"] });
    if (!review) throw new Error("Missing Emergency review");
    const reject = (cookies: Cookies) =>
      app.inject({
        url: `/api/versions/${String(number)}/emergency-review`,
        method: "POST",
        headers: { origin },
        cookies,
        payload: {
          decision: "reject",
          comment: "Restore the reviewed policy",
          reviewKey: review.reviewKey,
        },
      });
    const state = async () => ({
      decision: (
        await sql`select decisions,revert_id from emergency_commit where version=${number}`.execute(
          db,
        )
      ).rows,
      reverts: (
        await sql`select id from change_set where history_action='revert' and history_version=${number} order by id`.execute(
          db,
        )
      ).rows,
      audit: (
        await sql`select action,result from audit_entry where action in ('rejectEmergencyCommit','revertCommit') order by id`.execute(
          db,
        )
      ).rows,
    });

    const receipt =
      stage === "Receipt row" ? await reject(reviewer) : undefined;
    if (receipt) expect(receipt.statusCode, receipt.body).toBe(200);
    const before = await state();
    if (!receipt)
      expect(before).toEqual({
        decision: [{ decisions: {}, revert_id: null }],
        reverts: [],
        audit: [],
      });
    const lock =
      stage === "Revert preparation"
        ? sql`select pg_advisory_xact_lock(1314080582,69)`
        : sql`select from emergency_commit where version=${number} for update`;
    const denied = await expireWhileBlocked(
      { id, cookies: reviewer },
      expiry,
      lock,
      () => reject(reviewer),
    );
    expect(await state()).toEqual(before);
    expect(denied.statusCode, denied.body).toBe(403);

    const fresh = await session(id, false, [group]);
    const accepted = await reject(fresh);
    expect(accepted.statusCode, accepted.body).toBe(200);
    if (receipt) expect(accepted.json()).toEqual(receipt.json());
    const acceptedState = await state();
    expect(acceptedState.reverts).toEqual([
      { id: accepted.json<{ revertId: string }>().revertId },
    ]);
    expect(acceptedState.audit).toEqual([
      { action: "revertCommit", result: "success" },
      {
        action: "rejectEmergencyCommit",
        result: accepted.json<{ revertId: string }>().revertId,
      },
    ]);
    const replay = await reject(fresh);
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.json()).toEqual(accepted.json());
    expect(await state()).toEqual(acceptedState);
  },
  30000,
);
