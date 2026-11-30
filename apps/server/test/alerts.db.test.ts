import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { expect, it, vi } from "vitest";
import { sql } from "kysely";
import {
  checkRecovery,
  deliverDueAlerts,
  runArmDeployment,
  runRuleExpiry,
  startInstanceWorker,
  migrateJobQueue,
  openDatabase,
} from "@nsgfw/db";
import { splitRoleGrants } from "../../../scripts/split-role-grants.ts";
import { recoveryProbe } from "../../../scripts/test-recovery-probe.ts";
import { alertTransport } from "../src/alerts.js";
import { alertInbox, configureAlerts } from "./alert-fixture.js";
import {
  addSecondZone,
  address,
  allowCommit,
  app,
  db,
  edit,
  envId,
  origin,
  post,
  root,
  schema,
  session,
  tenantId,
  workspace,
  zone,
  type Cookies,
} from "./publication-fixture.js";

const vault = "offline-alerts";
const sender = "sender@example.test",
  recipient = "alerts@example.test";
const tokens = {
  vault: () => Promise.resolve("fake-vault-token"),
  graph: () => Promise.resolve("fake-graph-token"),
};
const requestTest = (cookies: Cookies) =>
  app.inject({
    method: "POST",
    url: "/api/instance/alerts/test",
    headers: { origin },
    cookies,
  });
const history = async (cookies: Cookies) => {
  const res = await app.inject({ url: "/api/instance/alerts", cookies });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<
    { id: string; kind: string; attempts: number; status: string }[]
  >();
};
async function grant(id: string, role: string, scope = "instance") {
  await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by) values(${tenantId},${scope},'user',${id},${role},'fixture')
    on conflict(tenant_id,scope,kind,principal_id) do update set role=excluded.role`.execute(
    db,
  );
}
const lockWaiter = async (statement: string) =>
  (
    await sql<{
      waiting: boolean;
    }>`select exists(select from pg_stat_activity where wait_event_type='Lock' and query ilike ${statement}) as waiting`.execute(
      db,
    )
  ).rows[0]?.waiting;
const changeChannel = (cookies: Cookies, alertChannel: unknown) =>
  app.inject({
    method: "PATCH",
    url: "/api/instance/settings",
    headers: { origin },
    cookies,
    payload: { alertChannel },
  });
const channelLock = "select pg_advisory_xact_lock(1314080582, 97)",
  channelShare = "select pg_advisory_xact_lock_shared(1314080582, 97)";
function pausedWebhook(secretName: string) {
  let resume = () => {};
  const paused = new Promise<void>((resolve) => (resume = resolve));
  let entered = () => {};
  const lookup = new Promise<void>((resolve) => (entered = resolve));
  const events: string[] = [];
  const transport = alertTransport(
    { NSGFW_KEY_VAULT_NAME: vault },
    tokens,
    async (url) => {
      if (String(url).startsWith(`https://${vault}.vault.azure.net/`)) {
        entered();
        await paused;
        return Response.json({ value: `https://${secretName}.example.test/` });
      }
      events.push("sent " + String(url));
      return new Response(null, { status: 204 });
    },
  );
  return { transport, lookup, resume, events };
}

it("sends failed Deployment and expiry alerts through the configured email alert channel and projects only current recipients", async () => {
  const admin = await session(randomUUID());
  const editorId = randomUUID(),
    ownerId = randomUUID(),
    viewerId = randomUUID();
  const editor = await session(editorId, false),
    owner = await session(ownerId, false),
    viewer = await session(viewerId, false);
  await grant(editorId, "editor", "zone:" + zone.id);
  await grant(ownerId, "viewer");
  await grant(viewerId, "viewer");
  await allowCommit(admin);
  await configureAlerts(admin, { kind: "email", address: recipient });
  const day = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
  const authorId = randomUUID(),
    committerId = randomUUID();
  const author = await session(authorId, false),
    committer = await session(committerId, false);
  await grant(authorId, "editor");
  await grant(committerId, "editor");
  await sql`update instance_commit_policy set sharing_enabled=true`.execute(db);
  const draft = await edit(author, "temporary", "Temporary access", "create", {
    destination: [zone.id],
    owner: { kind: "user", id: ownerId },
    expiryDate: day,
  });
  for (const [cookies, path] of [
    [author, "co-editors/" + committerId],
    [committer, "current"],
  ] as const) {
    const { token } = await workspace(cookies);
    const change = await app.inject({
      method: "PUT",
      url: "/api/change-sets/" + draft.setId + "/" + path,
      cookies,
      headers: { origin },
      payload: { token },
    });
    expect(change.statusCode, change.body).toBe(204);
  }
  const committed = await post(app, committer, {
    ...draft,
    token: (await workspace(committer)).token,
  });
  expect(committed.statusCode, committed.body).toBe(201);
  await runArmDeployment(
    db,
    tenantId,
    envId,
    () => Promise.reject(Error("Unexpected ARM write")),
    () => Promise.resolve({ status: "confirmed" }),
    () => Promise.resolve("Policy denied the Deployment"),
  );
  await runRuleExpiry(db, { tenantId });
  await runRuleExpiry(db, { tenantId });
  const failed: unknown = expect.objectContaining({
    kind: "deploymentFailed",
    environmentId: envId,
    version: 1,
  });
  const expiry: unknown = expect.objectContaining({
    kind: "expiryNotice",
    ruleId: "temporary",
    expiryDate: day,
  });
  expect(await alertInbox(admin)).toEqual(
    expect.arrayContaining([failed, expiry]),
  );
  for (const cookies of [author, committer])
    expect(await alertInbox(cookies)).toEqual(
      expect.arrayContaining([failed, expiry]),
    );
  expect(await alertInbox(owner)).toEqual([expiry]);
  expect(await alertInbox(editor)).toEqual([expiry]);
  expect(await alertInbox(viewer)).toEqual([]);
  await grant(editorId, "viewer", "zone:" + zone.id);
  expect(await alertInbox(editor)).toEqual([]);
  expect((await requestTest(viewer)).statusCode).toBe(403);
  expect(
    (await app.inject({ url: "/api/instance/alerts", cookies: viewer }))
      .statusCode,
  ).toBe(403);
  const sent: string[] = [];
  const transport = alertTransport(
    { NSGFW_MAIL_SENDER: sender },
    tokens,
    async (url, request) => {
      expect(String(url)).toBe(
        "https://graph.microsoft.com/v1.0/users/" +
          encodeURIComponent(sender) +
          "/sendMail",
      );
      expect(new Headers(request.headers).get("authorization")).toBe(
        "Bearer fake-graph-token",
      );
      const { message } = (await new Request(url, request).json()) as {
        message: { toRecipients: unknown; subject: string };
      };
      expect(message.toRecipients).toEqual([
        { emailAddress: { address: recipient } },
      ]);
      sent.push(message.subject);
      return new Response(null, { status: 202 });
    },
  );
  await deliverDueAlerts(db, tenantId, transport);
  expect(sent.sort()).toEqual(["Deployment failed", "Rule expiry notice"]);
  expect((await history(admin)).map((r) => r.status)).toEqual(["sent", "sent"]);
}, 25000);

it("delivers a waiting Change set once to the JSON alert channel through pg-boss and keeps the four-eyes Inbox scoped", async () => {
  const admin = await session(randomUUID()),
    reviewerId = randomUUID(),
    viewerId = randomUUID();
  await grant(reviewerId, "approver", "zone:" + zone.id);
  await grant(viewerId, "viewer");
  const reviewer = await session(reviewerId, false),
    viewer = await session(viewerId, false);
  await configureAlerts(admin, {
    kind: "webhook",
    format: "json",
    secretName: "alert-url",
  });
  const draft = await edit(admin, "review", "Review me", "create");
  const path = "/api/change-sets/" + draft.setId;
  const current = await workspace(admin);
  expect(
    (
      await app.inject({
        method: "PUT",
        url: path + "/details",
        cookies: admin,
        headers: { origin },
        payload: { token: current.token, description: "Review me", ticket: "" },
      })
    ).statusCode,
  ).toBe(204);
  const result = await app.inject({
    method: "POST",
    url: path + "/decision",
    cookies: admin,
    headers: { origin },
    payload: { revision: draft.revision, decision: "submit" },
  });
  expect(result.statusCode, result.body).toBe(204);
  const replay = await app.inject({
    method: "POST",
    url: path + "/decision",
    cookies: admin,
    headers: { origin },
    payload: { revision: draft.revision, decision: "submit" },
  });
  expect(replay.statusCode).toBe(409);
  expect(await alertInbox(reviewer)).toEqual([
    { id: draft.setId, kind: "approval", revision: draft.revision },
  ]);
  expect(await alertInbox(admin)).toEqual([]);
  expect(await alertInbox(viewer)).toEqual([]);
  const target = "https://receiver.example.test/alerts?sig=synthetic";
  const posts: unknown[] = [];
  const transport = alertTransport(
    { NSGFW_KEY_VAULT_NAME: vault },
    tokens,
    async (url, req) => {
      if (
        String(url) ===
        `https://${vault}.vault.azure.net/secrets/alert-url?api-version=2025-07-01`
      ) {
        expect(new Headers(req.headers).get("authorization")).toBe(
          "Bearer fake-vault-token",
        );
        return Response.json({ value: target });
      }
      expect(String(url)).toBe(target);
      expect(new Headers(req.headers).has("authorization")).toBe(false);
      const body = (await new Request(url, req).json()) as { id: string };
      expect(new Headers(req.headers).get("Idempotency-Key")).toBe(body.id);
      posts.push(body);
      return new Response(null, { status: 204 });
    },
  );
  const queue = schema + "_boss";
  await migrateJobQueue(address.href, queue);
  const stop = await startInstanceWorker(
    address.href,
    {
      permissions: () => Promise.resolve(),
      alerts: () => deliverDueAlerts(db, tenantId, transport),
    },
    queue,
  );
  try {
    await expect
      .poll(async () => (await history(admin))[0]?.status, { timeout: 12000 })
      .toBe("sent");
    expect(posts).toEqual([
      expect.objectContaining({
        kind: "waitingChangeSet",
        subject: draft.setId,
        detail: String(draft.revision),
      }),
    ]);
  } finally {
    await stop();
    await root.schema.dropSchema(queue).cascade().execute();
  }
}, 25000);

it("fences alert deliveries across replicas and Recovery, retries Teams with a rotated secret and cancels an obsolete channel", async () => {
  const admin = await session(randomUUID()),
    target = "https://workflow.example.test/path?sig=synthetic-";
  expect((await requestTest(admin)).statusCode).toBe(409);
  await configureAlerts(admin, {
    kind: "webhook",
    format: "teams",
    secretName: "workflow",
  });
  expect((await requestTest(admin)).statusCode).toBe(202);
  const ids: string[] = [];
  let lookups = 0;
  const transport = alertTransport(
    { NSGFW_KEY_VAULT_NAME: vault },
    tokens,
    async (url, req) => {
      if (
        String(url).startsWith(
          "https://" + vault + ".vault.azure.net/secrets/workflow?",
        )
      ) {
        return Response.json({ value: target + String(++lookups) });
      }
      expect(String(url)).toBe(target + String(lookups));
      expect(req.redirect).toBe("error");
      const body: unknown = await new Request(url, req).json();
      expect(body).toMatchObject({
        type: "message",
        attachments: [
          {
            contentType: "application/vnd.microsoft.card.adaptive",
            content: {
              type: "AdaptiveCard",
              body: [
                { text: "Alert channel test" },
                { text: "Instance alert channel" },
              ],
            },
          },
        ],
      });
      ids.push(new Headers(req.headers).get("Idempotency-Key") ?? "");
      if (lookups === 1) throw Error(String(url));
      return new Response(null, { status: 202 });
    },
  );
  const flush = () => deliverDueAlerts(db, tenantId, transport);
  await Promise.all([flush(), flush()]);
  const [retry] = await history(admin);
  expect(retry).toMatchObject({ status: "retry", attempts: 1 });
  await sql`update alert_delivery set due_at=now()`.execute(db);
  await sql`update instance_recovery set since=now()`.execute(db);
  await flush();
  expect(lookups).toBe(1);
  await sql`update instance_recovery set since=null`.execute(db);
  await Promise.all([flush(), flush()]);
  expect(ids).toEqual([retry?.id, retry?.id]);
  expect((await history(admin))[0]).toMatchObject({
    status: "sent",
    attempts: 2,
  });
  expect((await requestTest(admin)).statusCode).toBe(202);
  await configureAlerts(admin, null);
  await flush();
  expect((await history(admin))[0]).toMatchObject({
    status: "cancelled",
    attempts: 0,
  });
  const stored = await sql<{
    doc: string;
  }>`select row_to_json(t)::text as doc from alert_delivery t union all select row_to_json(s)::text from instance_settings s union all select row_to_json(a)::text from audit_entry a`.execute(
    db,
  );
  expect(JSON.stringify(stored.rows)).not.toContain("synthetic-");
});

it("recovers an unacknowledged alert delivery after the worker loses its database connection", async () => {
  const admin = await session(randomUUID());
  await configureAlerts(admin, { kind: "email", address: recipient });
  expect((await requestTest(admin)).statusCode).toBe(202);
  const ids: string[] = [];
  const worker = new Worker(
    new URL("./interrupted-alert.mjs", import.meta.url),
    {
      execArgv: [],
      workerData: { url: address.href, tenant: tenantId },
    },
  );
  try {
    const accepted: unknown = (
      await once(worker, "message", {
        signal: AbortSignal.timeout(10000),
      })
    )[0];
    if (typeof accepted !== "string") throw Error("Missing accepted alert ID");
    ids.push(accepted);
  } finally {
    await worker.terminate();
  }
  expect(await history(admin)).toMatchObject([
    { id: ids[0], status: "pending", attempts: 0 },
  ]);
  await deliverDueAlerts(db, tenantId, (_channel, event) => {
    ids.push(event.id);
    return Promise.resolve();
  });
  expect(ids).toHaveLength(2);
  expect(ids[1]).toBe(ids[0]);
  expect(await history(admin)).toMatchObject([
    { id: ids[0], status: "sent", attempts: 1 },
  ]);
});

it("uses TLS and a backend Key Vault password for the SMTP alert transport", async () => {
  const admin = await session(randomUUID());
  await configureAlerts(admin, { kind: "email", address: recipient });
  expect((await requestTest(admin)).statusCode).toBe(202);
  const sendMail = vi.fn(() => Promise.resolve({})),
    close = vi.fn();
  const smtp = vi.fn(() => ({ sendMail, close }));
  const transport = alertTransport(
    {
      NSGFW_KEY_VAULT_NAME: vault,
      NSGFW_MAIL_SENDER: sender,
      NSGFW_SMTP_HOST: "relay.example.test",
      NSGFW_SMTP_USER: "mailer",
      NSGFW_SMTP_PASSWORD_SECRET: "smtp-password",
    },
    tokens,
    (url) => {
      expect(String(url)).toBe(
        `https://${vault}.vault.azure.net/secrets/smtp-password?api-version=2025-07-01`,
      );
      return Promise.resolve(Response.json({ value: "offline-pass" }));
    },
    smtp,
  );
  const suffix = randomUUID().replaceAll("-", ""),
    apiRole = "alert_api_" + suffix,
    workerRole = "alert_worker_" + suffix;
  const connection = (role: string) => {
    const url = new URL(address);
    url.searchParams.set(
      "options",
      "-c search_path=" + schema + " -c role=" + role,
    );
    return openDatabase(url.href);
  };
  await sql.raw(await splitRoleGrants(apiRole, workerRole)).execute(db);
  const reader = connection(apiRole),
    worker = connection(workerRole);
  try {
    await sql`grant usage on schema ${sql.id(schema)} to ${sql.id(apiRole)},${sql.id(workerRole)}`.execute(
      db,
    );
    await expect(
      sql`update alert_delivery set status='sent'`.execute(reader),
    ).rejects.toMatchObject({ code: "42501" });
    await deliverDueAlerts(worker, tenantId, transport);
    expect(
      (
        await sql<{
          status: string;
        }>`select status from alert_delivery`.execute(reader)
      ).rows,
    ).toEqual([{ status: "sent" }]);
  } finally {
    await Promise.all([reader.destroy(), worker.destroy()]);
    for (const role of [apiRole, workerRole]) {
      await sql`drop owned by ${sql.id(role)}`.execute(db);
      await sql`drop role ${sql.id(role)}`.execute(db);
    }
  }
  expect(smtp).toHaveBeenCalledWith(
    expect.objectContaining({
      host: "relay.example.test",
      port: 587,
      requireTLS: true,
      auth: { user: "mailer", pass: "offline-pass" },
    }),
  );
  expect(sendMail).toHaveBeenCalledWith(
    expect.objectContaining({
      from: sender,
      to: recipient,
      subject: "Alert channel test",
      messageId: "<" + ((await history(admin))[0]?.id ?? "missing") + "@nsgfw>",
    }),
  );
  expect(close).toHaveBeenCalledOnce();
});

it("projects expiry notices to the current Rule owner and current destination Zone editors only", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  await addSecondZone("second");
  const formerOwnerId = randomUUID(),
    newOwnerId = randomUUID(),
    editorId = randomUUID();
  await grant(formerOwnerId, "viewer", "zone:" + zone.id);
  await grant(newOwnerId, "viewer", "zone:second");
  await grant(editorId, "editor", "zone:" + zone.id);
  await grant(editorId, "viewer", "zone:second");
  const formerOwner = await session(formerOwnerId, false),
    newOwner = await session(newOwnerId, false),
    editor = await session(editorId, false);
  const day = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
  const placed = await edit(admin, "temporary", "Temporary access", "create", {
    source: ["second"],
    destination: [zone.id],
    owner: { kind: "user", id: formerOwnerId },
    expiryDate: day,
  });
  expect((await post(app, admin, placed)).statusCode).toBe(201);
  await runRuleExpiry(db, { tenantId });
  const notice: unknown = expect.objectContaining({
    kind: "expiryNotice",
    ruleId: "temporary",
    expiryDate: day,
    notice: "upcoming",
  });
  expect(await alertInbox(formerOwner)).toEqual([notice]);
  expect(await alertInbox(editor)).toEqual([notice]);
  expect(await alertInbox(newOwner)).toEqual([]);
  const moved = await edit(admin, "temporary", "Temporary access", "edit", {
    source: ["second"],
    destination: ["second"],
    owner: { kind: "user", id: newOwnerId },
    expiryDate: day,
  });
  expect((await post(app, admin, moved)).statusCode).toBe(201);
  expect(await alertInbox(formerOwner)).toEqual([]);
  expect(await alertInbox(editor)).toEqual([]);
  expect(await alertInbox(newOwner)).toEqual([notice]);
  const hold = (audience: string, recipient: string) =>
    sql`insert into rule_expiry_notice(tenant_id,rule_id,expiry_date,kind,audience,recipient_id,reason)
      values(${tenantId},'temporary',${day},'held',${audience},${recipient},'closingToolPath')`.execute(
      db,
    );
  const held = {
    kind: "expiryNotice",
    id: JSON.stringify(["temporary", day, "held"]),
    ruleId: "temporary",
    expiryDate: day,
    notice: "held",
    reason: "closingToolPath",
  };
  await hold("instanceAdmins", tenantId);
  expect(await alertInbox(newOwner)).toEqual([notice]);
  expect(await alertInbox(admin)).toContainEqual(held);
  await hold("user", formerOwnerId);
  expect(await alertInbox(newOwner)).toEqual([held, notice]);
  expect(await alertInbox(formerOwner)).toEqual([]);
}, 25000);

it("holds a channel change until the claimed delivery attempt reaches its destination", async () => {
  const admin = await session(randomUUID());
  await configureAlerts(admin, {
    kind: "webhook",
    format: "json",
    secretName: "previous",
  });
  expect((await requestTest(admin)).statusCode).toBe(202);
  const { transport, lookup, resume, events } = pausedWebhook("previous");
  const delivery = deliverDueAlerts(db, tenantId, transport);
  try {
    await lookup;
    const patch = changeChannel(admin, null).then((result) => {
      events.push("patched " + String(result.statusCode));
    });
    await expect
      .poll(() => lockWaiter(channelLock), { timeout: 10000 })
      .toBe(true);
    expect(events).toEqual([]);
    resume();
    await Promise.all([delivery, patch]);
  } finally {
    resume();
    await delivery;
  }
  expect(events).toEqual([
    "sent https://previous.example.test/",
    "patched 204",
  ]);
  expect((await history(admin))[0]).toMatchObject({
    status: "sent",
    attempts: 1,
  });
});

it("keeps sign-in and other settings available while a delivery outlasts the statement timeout", async () => {
  const admin = await session(randomUUID());
  await configureAlerts(admin, {
    kind: "webhook",
    format: "json",
    secretName: "slow",
  });
  expect((await requestTest(admin)).statusCode).toBe(202);
  const { transport, lookup, resume, events } = pausedWebhook("slow");
  const delivery = deliverDueAlerts(db, tenantId, transport);
  const exclusive = async () =>
    (
      await sql<{ count: number }>`select count(*)::int as count from pg_locks
      where locktype='advisory' and classid=1314080582 and objid=97 and mode='ExclusiveLock'`.execute(
        db,
      )
    ).rows[0]?.count;
  try {
    await lookup;
    const paused = Date.now();
    const signedIn = await session(randomUUID());
    const settle = await app.inject({
      method: "PATCH",
      url: "/api/instance/settings",
      headers: { origin },
      cookies: signedIn,
      payload: { settleSeconds: 12 },
    });
    expect(settle.statusCode, settle.body).toBe(204);
    const busy = await changeChannel(admin, null);
    expect(busy.statusCode, busy.body).toBe(409);
    expect(busy.json()).toEqual({ code: "alertDeliveryRunning" });
    expect(await exclusive()).toBe(0);
    await new Promise((resolve) =>
      setTimeout(resolve, Math.max(0, paused + 3500 - Date.now())),
    );
    expect(events).toEqual([]);
    resume();
    await delivery;
  } finally {
    resume();
    await delivery;
  }
  expect(events).toEqual(["sent https://slow.example.test/"]);
  expect((await history(admin))[0]).toMatchObject({
    status: "sent",
    attempts: 1,
  });
  expect((await changeChannel(admin, null)).statusCode).toBe(204);
}, 25000);

const recoveryRow = async () =>
  (
    await sql<{
      pending: boolean;
      since: Date | null;
    }>`select check_pending as pending,since from instance_recovery`.execute(db)
  ).rows[0];
const pastStatementTimeout = (paused: number) =>
  new Promise((resolve) =>
    setTimeout(resolve, Math.max(0, paused + 3500 - Date.now())),
  );

it("commits a Recovery check while a delivery outlasts the statement timeout and observes Azure after its send", async () => {
  const admin = await session(randomUUID());
  await configureAlerts(admin, {
    kind: "webhook",
    format: "json",
    secretName: "slow",
  });
  expect((await requestTest(admin)).statusCode).toBe(202);
  const { transport, lookup, resume, events } = pausedWebhook("slow");
  const delivery = deliverDueAlerts(db, tenantId, transport);
  let check: Promise<unknown> | undefined;
  try {
    await lookup;
    const paused = Date.now();
    check = checkRecovery(db, {
      ...recoveryProbe,
      observe: () => {
        events.push("observed");
        return recoveryProbe.observe();
      },
    }).then(
      () => "checked",
      (error: unknown) => error,
    );
    await expect
      .poll(async () => (await recoveryRow())?.pending, { timeout: 10000 })
      .toBe(true);
    await pastStatementTimeout(paused);
    expect(events).toEqual([]);
    resume();
    await delivery;
    expect(await check).toBe("checked");
  } finally {
    resume();
    await Promise.allSettled([delivery, check]);
  }
  expect(events).toEqual(["sent https://slow.example.test/", "observed"]);
  expect(await recoveryRow()).toEqual({ pending: false, since: null });
}, 25000);

it("starts Recovery while a delivery outlasts the statement timeout, drains its send and holds later deliveries", async () => {
  const admin = await session(randomUUID());
  await configureAlerts(admin, {
    kind: "webhook",
    format: "json",
    secretName: "slow",
  });
  expect((await requestTest(admin)).statusCode).toBe(202);
  const { transport, lookup, resume, events } = pausedWebhook("slow");
  const delivery = deliverDueAlerts(db, tenantId, transport);
  let activation: Promise<number> | undefined;
  try {
    await lookup;
    const paused = Date.now();
    activation = app
      .inject({
        url: "/api/instance/recovery",
        method: "POST",
        headers: { origin },
        cookies: admin,
        payload: { reason: "operator drill" },
      })
      .then((result) => {
        events.push("recovery " + String(result.statusCode));
        return result.statusCode;
      });
    await expect
      .poll(async () => (await recoveryRow())?.since, { timeout: 10000 })
      .toBeInstanceOf(Date);
    await pastStatementTimeout(paused);
    expect(events).toEqual([]);
    resume();
    await Promise.all([delivery, activation]);
  } finally {
    resume();
    await Promise.allSettled([delivery, activation]);
  }
  expect(events).toEqual(["sent https://slow.example.test/", "recovery 204"]);
  await sql`insert into alert_delivery(tenant_id,kind,subject,detail,channel)
    select tenant_id,'test','Instance alert channel','',overrides->'alertChannel'
    from instance_settings where tenant_id=${tenantId}`.execute(db);
  const held = vi.fn(() => Promise.resolve());
  await deliverDueAlerts(db, tenantId, held);
  expect(held).not.toHaveBeenCalled();
  expect(
    (
      await sql<{
        status: string;
      }>`select status from alert_delivery order by created_at`.execute(db)
    ).rows,
  ).toEqual([{ status: "sent" }, { status: "pending" }]);
}, 25000);

it("cancels a claimed delivery when a committed channel change already held the alert channel lock", async () => {
  const admin = await session(randomUUID());
  await configureAlerts(admin, { kind: "email", address: recipient });
  expect((await requestTest(admin)).statusCode).toBe(202);
  const sent: string[] = [];
  let patch: ReturnType<typeof changeChannel> | undefined;
  let delivery: Promise<void> | undefined;
  await db.transaction().execute(async (audit) => {
    // The PATCH appends its audit entry under this lock after it has updated the row.
    await sql`select pg_advisory_xact_lock(1314080582, 65)`.execute(audit);
    patch = changeChannel(admin, {
      kind: "email",
      address: "replacement@example.test",
    });
    await expect
      .poll(() => lockWaiter("select pg_advisory_xact_lock%"), {
        timeout: 10000,
      })
      .toBe(true);
    delivery = deliverDueAlerts(db, tenantId, (_channel, message) => {
      sent.push(message.id);
      return Promise.resolve();
    });
    await expect
      .poll(() => lockWaiter(channelShare), { timeout: 10000 })
      .toBe(true);
  });
  expect((await patch)?.statusCode).toBe(204);
  await delivery;
  expect(sent).toEqual([]);
  expect((await history(admin))[0]).toMatchObject({
    kind: "test",
    status: "cancelled",
    attempts: 0,
  });
});

it("checks current group membership before an administrator changes the alert channel", async () => {
  const memberId = randomUUID(),
    admins = randomUUID();
  await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by)
    values(${tenantId},'instance','group',${admins},'admin','fixture')`.execute(
    db,
  );
  const member = await session(memberId, false, [admins]);
  await configureAlerts(member, { kind: "email", address: recipient });
  await session(memberId, false, []);
  expect((await changeChannel(member, null)).statusCode).toBe(403);
  const owner = await session(randomUUID());
  const [stored] = (
    await sql<{
      channel: unknown;
    }>`select overrides->'alertChannel' as channel from instance_settings where tenant_id=${tenantId}`.execute(
      db,
    )
  ).rows;
  expect(stored?.channel).toEqual({ kind: "email", address: recipient });
  expect((await changeChannel(owner, null)).statusCode).toBe(204);
});
