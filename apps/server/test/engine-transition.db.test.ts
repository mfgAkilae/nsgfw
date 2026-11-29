import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { sql } from "kysely";
import { expect, it } from "vitest";
import {
  auditTransaction,
  loadPreview,
  publishVersion,
  prepareRetranslation,
  submitPreparedExpiries,
  publishApprovedExpiries,
  publishScheduledCommits,
  runRuleExpiry,
} from "@nsgfw/db";
import {
  readToolPaths,
  reviewToolPaths,
} from "../../../packages/db/src/tool-paths.js";
import {
  engineVersion,
  versionWriteState,
  type TranslationSnapshot,
} from "@nsgfw/engine";
import {
  ruleBaseValues,
  translationValues,
} from "../../../packages/db/src/version-values.js";
import {
  app,
  approvalKey,
  replica,
  restartServer,
  db,
  edit,
  envId,
  options,
  origin,
  post,
  session,
  tenantId,
  vnetId,
  zone as fixtureZone,
  subscriptionId,
} from "./publication-fixture.js";

async function historicalVersion(
  split = false,
  secondCorrection = false,
  expiring = false,
) {
  const otherEnv = split ? randomUUID() : envId,
    otherSub = split ? randomUUID() : subscriptionId;
  const otherVnet = vnetId.replace(subscriptionId, otherSub);
  if (split) {
    const env = await db
      .selectFrom("environment")
      .selectAll()
      .where("id", "=", envId)
      .executeTakeFirstOrThrow();
    await db
      .insertInto("environment")
      .values({
        ...env,
        id: otherEnv,
        name: "Other Environment",
        scope: JSON.stringify({
          kind: "subscriptions",
          subscriptionIds: [otherSub],
        }),
      })
      .execute();
    await db
      .insertInto("environment_member")
      .values({
        environment_id: otherEnv,
        resource: "/subscriptions/" + otherSub,
      })
      .execute();
  }
  const raw = await readFile(
    new URL(
      "../../../packages/engine/test/fixtures/engine-1.1.1.json",
      import.meta.url,
    ),
    "utf8",
  );
  const ids: Record<string, string> = {
    "nsg-a": fixtureZone.managedNsgId,
    "nsg-b":
      fixtureZone.managedNsgId.replace(subscriptionId, otherSub) + "-other",
    "subnet-a": fixtureZone.subnetId,
    "subnet-b":
      fixtureZone.subnetId.replace(subscriptionId, otherSub) + "-other",
  };
  const prior = JSON.parse(raw, (_key, v: unknown) =>
    typeof v === "string" ? (ids[v] ?? v) : v,
  ) as TranslationSnapshot & { engineVersion: string };

  const snapshot = {
    ...prior,
    nsgs: prior.nsgs.map((n) =>
      secondCorrection && n.zoneId === "other"
        ? {
            ...n,
            inbound: n.inbound.map((r) =>
              r.name === "nsgfw-denyall-in"
                ? { ...r, name: "old-deny-all" }
                : r,
            ),
          }
        : n,
    ),
    base: {
      ...prior.base,
      rules: prior.base.rules.map((r) =>
        expiring ? { ...r, expiryDate: "2099-01-01" } : r,
      ),
      zones: prior.base.zones.map((z) => ({
        ...z,
        environmentId: z.id === "other" ? otherEnv : envId,
        vnetId: z.id === "other" ? otherVnet : vnetId,
      })),
    },
    inventory: {
      ...prior.inventory,
      subnets: (prior.inventory.subnets ?? []).map((s) => ({
        ...s,
        vnetId: s.id === ids["subnet-b"] ? otherVnet : vnetId,
      })),
      vnets: (prior.inventory.vnets ?? []).flatMap((v) =>
        [...new Set([vnetId, otherVnet])].map((id) => ({ ...v, id })),
      ),
    },
  };
  const admin = await session("publisher");
  const set = await db
    .insertInto("change_set")
    .values({
      tenant_id: tenantId,
      owner_id: "publisher",
      base_version: 0,
      revision: 1,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await auditTransaction(db, async (trx, record) => {
    const review = reviewToolPaths(
      set.id,
      1,
      await readToolPaths(trx, tenantId),
      options.paths,
    );
    await publishVersion(
      trx,
      1,
      { id: "publisher", name: "Publisher" },
      {
        setId: set.id,
        revision: 1,
        token: randomUUID(),
        description: "Historical translation",
      },
      ruleBaseValues(snapshot.base),
      translationValues(snapshot),
      review.reviewKey,
      snapshot,
      record,
    );
    await sql`update version_commit set engine_version=${prior.engineVersion} where number=1`.execute(
      trx,
    );
  });
  const deployed = versionWriteState(snapshot);
  await db
    .deleteFrom("deployed_state")
    .where("environment_id", "=", envId)
    .execute();
  await db
    .insertInto("deployed_state")
    .values([
      ...deployed.nsgs.map((n) => ({
        environment_id: n.zoneId === "other" ? otherEnv : envId,
        kind: "nsg" as const,
        resource_id: n.managedNsgId,
        value: JSON.stringify(n),
      })),
      ...deployed.subnets.map((s) => ({
        environment_id: s.zoneId === "other" ? otherEnv : envId,
        kind: "subnet" as const,
        resource_id: s.subnetId,
        value: JSON.stringify(s),
      })),
    ])
    .execute();
  return { admin, prior };
}
const tick = () =>
  submitPreparedExpiries(
    db,
    tenantId,
    () => Promise.resolve({ blocked: false, findings: [] }),
    options.paths,
  );
const runApproved = () =>
  publishApprovedExpiries(db, options, () => Promise.resolve(null));
async function proposal(cookies: Awaited<ReturnType<typeof session>>) {
  await tick();
  const response = await replica.inject({
    url: "/api/change-sets/reviews",
    cookies,
  });
  expect(response.statusCode, response.body).toBe(200);
  return response
    .json<
      {
        id: string;
        revision: number;
        retranslation?: boolean;
        policyPending?: boolean;
        canReject: boolean;
        canApprove: boolean;
        proposalCommit?: { token: string; description: string };
      }[]
    >()
    .find((r) => r.retranslation && !r.policyPending);
}
async function openProposal(cookies: Awaited<ReturnType<typeof session>>) {
  const row = await proposal(cookies);
  if (!row) throw new Error("Missing Re-translation in review inbox");
  return row;
}
function manualPublication(row: Awaited<ReturnType<typeof openProposal>>) {
  if (!row.proposalCommit) throw new Error("Missing manual Commit");
  return row.proposalCommit;
}
it("shows only the edit in the ordinary Preview and queues its Commit behind the reviewed engine output", async () => {
  const { admin, prior } = await historicalVersion();
  const editorId = randomUUID();
  const editor = await session(editorId, false);
  const put = (url: string, payload: Record<string, string>) =>
    app.inject({
      method: "PUT",
      url,
      headers: { origin },
      cookies: admin,
      payload,
    });
  const grant = (scope: string, role: string) =>
    put("/api/access/assignments", {
      scope,
      role,
      principalId: editorId,
      kind: "user",
    });
  expect((await grant("instance", "viewer")).statusCode).toBe(204);
  expect((await grant("zone:other", "editor")).statusCode).toBe(204);
  const draft = await edit(editor, "other-rule", "Other access", "create", {
    source: ["other"],
    destination: ["other"],
    action: "allow",
  });
  const loaded = await loadPreview(db, {
    set_id: draft.setId,
    revision: draft.revision,
  });
  expect(loaded?.stored?.engineVersion).toBe(prior.engineVersion);
  const retained = await replica.inject({
    url: `/api/change-sets/${draft.setId}/previews/${String(draft.revision)}`,
    cookies: editor,
  });
  expect(retained.json()).toMatchObject({
    artifact: {
      status: "ready",
      waitingForRetranslation: true,
      preview: { affectedZoneIds: ["other"] },
    },
  });
  expect((await post(app, editor, draft)).json()).toMatchObject({
    reason: "approvalRequired",
  });
  expect(
    (await put("/api/instance/approval", { level: "none" })).statusCode,
  ).toBe(204);
  const queued = await post(app, editor, draft);
  expect(queued.statusCode, queued.body).toBe(202);
  expect((await post(replica, editor, draft)).statusCode).toBe(202);
  await restartServer("app", {});
  await Promise.all([
    prepareRetranslation(db, tenantId),
    prepareRetranslation(db, tenantId),
  ]);
  await expect
    .poll(() => proposal(admin), { timeout: 15000 })
    .toMatchObject({
      canReject: false,
      canApprove: false,
      proposalCommit: {
        description: "Re-translation · " + engineVersion,
      },
    });
  const row = await openProposal(admin);
  const preview = await app.inject({
    url: `/api/change-sets/${row.id}/previews/${String(row.revision)}`,
    cookies: admin,
  });
  expect(preview.json()).toMatchObject({
    artifact: {
      edits: [],
      preview: {
        affectedZoneIds: ["edge"],
        nsgs: [{ managedNsgId: fixtureZone.managedNsgId }],
      },
    },
  });
  expect(preview.body).toContain("::c000:208");
  const decide = await app.inject({
    method: "POST",
    url: `/api/change-sets/${row.id}/decision`,
    headers: { origin },
    cookies: admin,
    payload: {
      decision: "reject",
      revision: row.revision,
      comment: "old image",
    },
  });
  expect(decide.statusCode).toBe(403);
  await runApproved();
  const head = () =>
    db
      .selectFrom("rule_base_version")
      .select("number")
      .orderBy("number", "desc")
      .executeTakeFirstOrThrow();
  expect((await head()).number).toBe(1);
  const publish = {
    setId: row.id,
    revision: row.revision,
    ...manualPublication(row),
  };
  expect((await post(app, editor, publish)).statusCode).toBe(403);
  const committed = await post(app, admin, publish);
  expect(committed.statusCode, committed.body).toBe(201);
  expect((await post(replica, admin, publish)).statusCode).toBe(200);
  await expect
    .poll(
      async () => {
        await publishScheduledCommits(db, options, () => Promise.resolve(null));
        return (await head()).number;
      },
      { timeout: 15000 },
    )
    .toBe(3);
  expect(await proposal(admin)).toBeUndefined();
  const version = (
    await app.inject({ url: "/api/versions/2/export", cookies: admin })
  ).json<{ engine: string; generatedNsgs: TranslationSnapshot["nsgs"] }>();
  expect(version.engine).toBe(engineVersion);
  expect(
    version.generatedNsgs
      .find((n) => n.zoneId === "edge")
      ?.inbound.find(
        (r) => r.origin.kind === "rule" && r.origin.ruleId === "access",
      ),
  ).toMatchObject({ source: ["::c000:208"], priority: 971 });
}, 45000);

it("automatically publishes the approved tool Change set once after Recovery reopens", async () => {
  const { admin } = await historicalVersion();
  await prepareRetranslation(db, tenantId);
  await expect
    .poll(() => proposal(admin), { timeout: 15000 })
    .toMatchObject({ canReject: false, canApprove: true });
  const row = await openProposal(admin);
  const approve = await app.inject({
    method: "POST",
    url: `/api/change-sets/${row.id}/decision`,
    headers: { origin },
    cookies: admin,
    payload: {
      decision: "approve",
      revision: row.revision,
      approvalKey: await approvalKey(
        admin,
        `/api/change-sets/${row.id}`,
        row.revision,
      ),
    },
  });
  expect(approve.statusCode, approve.body).toBe(204);
  await sql`update instance_recovery set since=clock_timestamp(),reason='restore'`.execute(
    db,
  );
  await runApproved();
  expect(
    (await sql`select from version_commit where set_id=${row.id}`.execute(db))
      .rows,
  ).toHaveLength(0);
  await sql`update instance_recovery set since=null,reason=null`.execute(db);
  await runApproved();
  await runApproved();
  expect(
    (
      await sql`select from version_commit where set_id=${row.id} and actor_id='tool:retranslation'`.execute(
        db,
      )
    ).rows,
  ).toHaveLength(1);
}, 30000);

it("publishes a disjoint ordinary Commit and rebases the same open Re-translation", async () => {
  const { admin } = await historicalVersion(true);
  await app.inject({
    method: "PUT",
    url: "/api/instance/approval",
    cookies: admin,
    headers: { origin },
    payload: { level: "none" },
  });
  await expect
    .poll(() => proposal(admin), { timeout: 15000 })
    .toMatchObject({ retranslation: true });
  const old = await openProposal(admin);
  const draft = await edit(admin, "other-rule", "Disjoint", "create", {
    source: ["other"],
    destination: ["other"],
    action: "allow",
  });
  const res = await post(replica, admin, draft);
  expect(res.statusCode, res.body).toBe(201);
  const {
    rows: [v],
  } = await sql<{
    pending: boolean;
    source: string[];
  }>`select translation_pending as pending,(select value->'rule'->'source' from version_fact where kind='nsgRule' and value->'rule'->>'name'='nsgfw-raccess-in-26aa18fd' and end_version is null) as source from version_commit where number=2`.execute(
    db,
  );
  expect(v?.pending).toBe(true);
  expect(v?.source).not.toContain("::c000:208");
  await expect
    .poll(() => proposal(admin), { timeout: 15000 })
    .toMatchObject({ id: old.id, revision: old.revision + 1 });
  const stale = await post(app, admin, {
    setId: old.id,
    revision: old.revision,
    ...manualPublication(old),
  });
  expect(stale.statusCode).toBe(409);
}, 30000);

it("carries only the expiring Allow Rule's Environment, preserving the other Preview and recording Approval afterwards", async () => {
  const { admin } = await historicalVersion(true, true, true);
  await expect
    .poll(() => proposal(admin), { timeout: 15000 })
    .toMatchObject({ retranslation: true });
  const old = await openProposal(admin);
  await runRuleExpiry(db, options, new Date("2099-01-02"));
  const reviews = await app.inject({
    url: "/api/versions/emergency-reviews",
    cookies: admin,
  });
  expect(reviews.json()).toMatchObject([
    { version: 2, scopes: ["zone:edge"], retranslationCarry: true },
  ]);
  const [postReview] = reviews.json<{ reviewKey: string }[]>();
  if (!postReview) throw new Error("Missing Approval afterwards");
  const afterwards = (decision: "approve" | "reject") =>
    app.inject({
      method: "POST",
      url: "/api/versions/2/emergency-review",
      cookies: admin,
      headers: { origin },
      payload: {
        decision,
        comment: "Reviewed",
        reviewKey: postReview.reviewKey,
      },
    });
  expect((await afterwards("reject")).statusCode).toBe(403);
  expect((await afterwards("approve")).statusCode).toBe(200);
  await expect
    .poll(() => proposal(admin), { timeout: 15000 })
    .toMatchObject({ id: old.id, revision: old.revision + 1 });
  const row = await openProposal(admin);
  const p = await app.inject({
    url: `/api/change-sets/${row.id}/previews/${String(row.revision)}`,
    cookies: admin,
  });
  expect(p.json()).toMatchObject({
    artifact: { edits: [], preview: { affectedZoneIds: ["other"] } },
  });
  await runRuleExpiry(db, options, new Date("2099-01-02"));
  expect(
    (await sql`select from version_commit where number>1`.execute(db)).rows,
  ).toHaveLength(1);
}, 30000);

it("binds the combined Emergency Commit write plan and post-commit review to the affected Environment", async () => {
  const { admin } = await historicalVersion(true, true);
  await expect
    .poll(() => proposal(admin), { timeout: 15000 })
    .toMatchObject({ retranslation: true });
  const old = await openProposal(admin);
  const draft = await edit(admin, "urgent", "Urgent", "create", {
    source: ["edge"],
    destination: ["edge"],
    action: "allow",
  });
  const res = await app.inject({
    method: "POST",
    url: `/api/change-sets/${draft.setId}/previews/${String(draft.revision)}/emergency`,
    headers: { origin },
    cookies: admin,
  });
  expect(res.statusCode, res.body).toBe(200);
  const emergency = {
    ...draft,
    emergency: {
      reviewKey: res.json<{ reviewKey: string }>().reviewKey,
      reason: "Incident",
      waivers: {},
    },
  };
  const publish = () =>
    replica.inject({
      method: "POST",
      url: "/api/versions/emergency",
      headers: { origin },
      cookies: admin,
      payload: emergency,
    });
  const response = await publish();
  expect(response.statusCode, response.body).toBe(201);
  expect((await publish()).statusCode).toBe(200);
  expect(
    (
      await app.inject({
        url: "/api/versions/emergency-reviews",
        cookies: admin,
      })
    ).json(),
  ).toMatchObject([{ version: 2, scopes: ["zone:edge"] }]);
  await expect
    .poll(() => proposal(admin), { timeout: 15000 })
    .toMatchObject({ id: old.id, revision: old.revision + 1 });
  const row = await openProposal(admin);
  const p = await app.inject({
    url: `/api/change-sets/${row.id}/previews/${String(row.revision)}`,
    cookies: admin,
  });
  expect(p.json()).toMatchObject({
    artifact: { preview: { affectedZoneIds: ["other"] } },
  });
}, 30000);

it("refreshes an ordinary Preview from the old image and leaves an unchanged translation without a proposal", async () => {
  const admin = await session("unchanged");
  await prepareRetranslation(db, tenantId);
  expect(await proposal(admin)).toBeUndefined();
  const old = await historicalVersion();
  const draft = await edit(old.admin, "old-edit", "Existing change", "create", {
    source: ["other"],
    destination: ["other"],
    action: "allow",
  });
  // 036 stored readBaseVersion and the result, but no reviewEngine stamp.
  await sql`update change_set_preview set summary=summary-'reviewEngine' where set_id=${draft.setId} and revision=${draft.revision}`.execute(
    db,
  );
  await prepareRetranslation(db, tenantId);
  await prepareRetranslation(db, tenantId);
  await expect
    .poll(
      async () => {
        const r = await replica.inject({
          url: "/api/change-sets/current/preview",
          cookies: old.admin,
        });
        return r.json<{
          revision: number;
          summary: { status: string } | null;
        }>();
      },
      { timeout: 15000 },
    )
    .toMatchObject({
      revision: draft.revision + 1,
      summary: { status: "ready", waitingForRetranslation: true },
    });
  const rows =
    await sql`select from change_set_preview where set_id=${draft.setId}`.execute(
      db,
    );
  expect(rows.rows).toHaveLength(2);
}, 30000);

it("releases the queue after a full expiry carry and rechecks the queued editor's changed Scope", async () => {
  const { admin } = await historicalVersion(false, false, true);
  const principalId = randomUUID(),
    editor = await session(principalId, false);
  const put = (url: string, payload: object) =>
    app.inject({
      method: "PUT",
      url,
      payload,
      headers: { origin },
      cookies: admin,
    });
  expect(
    (await put("/api/instance/approval", { level: "none" })).statusCode,
  ).toBe(204);
  const role = (role: string) =>
    put("/api/access/assignments", {
      scope: "instance",
      principalId,
      kind: "user",
      role,
    });
  expect((await role("editor")).statusCode).toBe(204);
  const draft = await edit(editor, "regular", "Regular Commit", "create", {
    source: ["other"],
    destination: ["other"],
    action: "allow",
  });
  expect((await post(app, editor, draft)).statusCode).toBe(202);
  expect((await role("viewer")).statusCode).toBe(204);
  await runRuleExpiry(db, options, new Date("2099-01-02"));
  await publishScheduledCommits(db, options, () => Promise.resolve(null));
  const notices = await app.inject({
    url: "/api/change-sets/schedule-notices",
    cookies: editor,
  });
  expect(notices.json()).toMatchObject([
    { setId: draft.setId, reason: "editorRequired" },
  ]);
  expect(
    (
      await sql`select translation_pending from version_commit where number>1`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ translation_pending: false }]);
  expect(await proposal(admin)).toBeUndefined();
}, 30000);
