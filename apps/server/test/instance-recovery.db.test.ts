import { createHash, randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import {
  auditChainHealth,
  checkRecovery,
  collectAudit,
  nextVersionNumber,
  openDatabase,
  recoveryCheckDue,
  runRuleExpiry,
  recoveryStatus,
  verifyAuditIfDue,
  withRecoveryWrite,
} from "@nsgfw/db";
import { recoveryProbe } from "../../../scripts/test-recovery-probe.ts";
import {
  address,
  allowCommit,
  app,
  db,
  edit,
  envId,
  origin,
  post,
  replica,
  restartServer,
  session,
  tenantId,
  zone,
} from "./publication-fixture.js";

const url = "/api/instance/recovery";
const adminId = randomUUID();
const cookieHash = (token: string) =>
  createHash("sha256").update(token).digest("base64url");

it("fences new replica writes while draining an admitted write, revokes sessions and binds each recovery Overwrite", async () => {
  const peer = openDatabase(address.href),
    cookies = await session(adminId);
  let signalStart = () => {},
    signalFinish = () => {};
  const started = new Promise<void>((r) => {
    signalStart = r;
  });
  const release = new Promise<void>((r) => {
    signalFinish = r;
  });
  const write = withRecoveryWrite(peer, "automatic", () => {
    signalStart();
    return release;
  });
  try {
    await started;
    const activation = app
      .inject({
        url,
        method: "POST",
        headers: { origin },
        cookies,
        payload: { reason: "operator drill" },
      })
      .then((r) => r.statusCode);
    await expect
      .poll(
        async () => (await replica.inject(url)).json<{ mode: string }>().mode,
      )
      .toBe("recovery");
    const denied = vi.fn(() => Promise.resolve(1));
    await expect(
      withRecoveryWrite(peer, "automatic", denied),
    ).rejects.toThrow();
    signalFinish();
    expect(await activation).toBe(204);
    expect(
      (await replica.inject({ url: "/api/session", cookies })).json(),
    ).toMatchObject({
      status: "signed-out",
      recovery: {
        reason: "operator drill",
        since: expect.any(String) as string,
      },
    });
    const fresh = await session(adminId);
    await sql`insert into rule_base_value(kind,id,first_version,value) values ('rule','expiry-drill',0,'{"id":"expiry-drill","name":"Overdue allow","enabled":true,"action":"allow","expiryDate":"2001-01-01"}')`.execute(
      db,
    );
    await runRuleExpiry(db, { tenantId });
    expect(
      (
        await app.inject({ url: "/api/instance/rule-expiry", cookies: fresh })
      ).json(),
    ).toMatchObject({
      overdueRules: [
        { id: "expiry-drill", name: "Overdue allow", expiryDate: "2001-01-01" },
      ],
    });
    const intent = {
      kind: "overwrite" as const,
      tenantId,
      actor: {
        id: adminId,
        sessionHash: cookieHash(fresh["__Host-nsgfw-session"]),
      },
      environmentId: envId,
      resourceId: zone.managedNsgId,
    };
    expect(
      await withRecoveryWrite(peer, intent, (id) => Promise.resolve(id)),
    ).toBe(zone.managedNsgId);
    await expect(
      withRecoveryWrite(peer, { ...intent, resourceId: "missing" }, denied),
    ).rejects.toThrow();
    await expect(
      withRecoveryWrite(
        peer,
        {
          ...intent,
          actor: {
            id: adminId,
            sessionHash: cookieHash(cookies["__Host-nsgfw-session"]),
          },
        },
        denied,
      ),
    ).rejects.toThrow();
    expect(denied).not.toHaveBeenCalled();
  } finally {
    signalFinish();
    await write;
    await peer.destroy();
  }
});

it("keeps a failed daily check fenced and forks the restored tail exactly once for a handled marker", async () => {
  const admin = await session(adminId);
  const tail = (await collectAudit(db, {}))?.entries.at(-1);
  if (!tail) throw Error("Expected restored audit tail");
  const instance = await db
    .selectFrom("nsgfw_instance")
    .select("id")
    .executeTakeFirstOrThrow();
  await sql`update instance_recovery set checked_at=now()-interval '25 hours'`.execute(
    db,
  );
  expect(await recoveryCheckDue(db)).toBe(true);
  await expect(
    checkRecovery(db, {
      ...recoveryProbe,
      observe: () => Promise.reject(Error("partial inventory")),
    }),
  ).rejects.toThrow();
  expect((await app.inject(url)).json<{ mode: string }>().mode).toBe(
    "checking",
  );
  const probe = {
    ...recoveryProbe,
    marker: "vault backup 2030-01-01T00:00:00Z",
    observe: vi.fn(async () => ({
      objectId: (await recoveryProbe.observe()).objectId,
      highest: 7,
    })),
  };
  await checkRecovery(db, probe);
  await checkRecovery(db, probe);
  expect(probe.observe).toHaveBeenCalledWith(instance.id, expect.any(Array));
  const events =
    (
      await collectAudit(db, {
        after: tail.id,
        afterHash: tail.hash,
      })
    )?.entries ?? [];
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    kind: "recovery",
    previousHash: tail.hash,
    result: "Highest observed Azure Version: 7",
  });
  await verifyAuditIfDue(db);
  expect(await auditChainHealth(db)).toMatchObject({
    status: "intact",
    recoveryId: events[0]?.id,
  });
  expect(await nextVersionNumber(db, 0)).toBe(10008);
  expect(
    (await app.inject({ url: "/api/session", cookies: admin })).json<{
      status: string;
    }>().status,
  ).toBe("signed-out");
  // #95 owns ending the mode. Exercise the released publisher after that transition.
  await sql`update instance_recovery set since=null,reason=null`.execute(db);
  const fresh = await session(adminId);
  await allowCommit(fresh);
  const request = await edit(fresh, "disabled", "Documentation", "create", {
    enabled: false,
  });
  expect((await post(app, fresh, request)).statusCode).toBe(201);
  expect(
    await db
      .selectFrom("rule_base_version")
      .select("number")
      .orderBy("number", "desc")
      .executeTakeFirst(),
  ).toEqual({ number: 10008 });
  await checkRecovery(db, probe);
  expect((await recoveryStatus(db)).mode).toBe("normal");
  expect(await nextVersionNumber(db, 10008)).toBe(10009);
});

it("starts a new recovery event for a backup taken in Recovery, once per restore marker", async () => {
  const first = {
    ...recoveryProbe,
    marker: "first backup",
    observe: async () => ({ ...(await recoveryProbe.observe()), highest: 7 }),
  };
  await checkRecovery(db, first);
  const firstStatus = await recoveryStatus(db);
  expect(await nextVersionNumber(db, 0)).toBe(10008);
  const restored = await session(adminId);
  const tail = (await collectAudit(db, {}))?.entries.at(-1);
  if (!tail) throw Error("Missing restored audit tail");
  const next = { ...first, marker: "second backup" };
  // If the fork cannot be appended, the restored state survives intact for retry.
  await sql`alter table audit_entry add constraint refuse_second_restore
    check(reason<>'Database restore: second backup') not valid`.execute(db);
  await expect(checkRecovery(db, next)).rejects.toThrow(
    /refuse_second_restore/,
  );
  expect(await recoveryStatus(db)).toMatchObject({
    since: firstStatus.since,
    reason: firstStatus.reason,
    checkComplete: false,
  });
  expect(await nextVersionNumber(db, 0)).toBe(10008);
  expect(
    (await replica.inject({ url: "/api/session", cookies: restored })).json(),
  ).toMatchObject({ status: "signed-in" });
  await sql`alter table audit_entry drop constraint refuse_second_restore`.execute(
    db,
  );
  // Another replica can finish the persisted marker even without it in its environment.
  await checkRecovery(db, { ...recoveryProbe, observe: first.observe });
  const active = await recoveryStatus(db);
  expect(active.reason).toBe("Database restore: second backup");
  expect(Date.parse(active.since ?? "")).toBeGreaterThan(
    Date.parse(firstStatus.since ?? ""),
  );
  expect(
    (await replica.inject({ url: "/api/session", cookies: restored })).json(),
  ).toMatchObject({ status: "signed-out" });
  expect(await nextVersionNumber(db, 0)).toBe(20008);
  const fork = (
    await collectAudit(db, { after: tail.id, afterHash: tail.hash })
  )?.entries;
  expect(fork).toHaveLength(1);
  expect(fork?.[0]).toMatchObject({
    kind: "recovery",
    previousHash: tail.hash,
    reason: active.reason,
    result: "Highest observed Azure Version: 7",
  });
  const after = await session(adminId);
  await checkRecovery(db, next);
  await checkRecovery(db, first);
  expect(await recoveryStatus(db)).toMatchObject({
    since: active.since,
    reason: active.reason,
  });
  expect(await nextVersionNumber(db, 0)).toBe(20008);
  expect(
    (await replica.inject({ url: "/api/session", cookies: after })).json(),
  ).toMatchObject({ status: "signed-in" });
  expect(
    (await collectAudit(db, {}))?.entries.filter((e) => e.kind === "recovery"),
  ).toHaveLength(2);
  await verifyAuditIfDue(db);
  expect(await auditChainHealth(db)).toMatchObject({
    status: "intact",
    recoveryId: fork?.[0]?.id,
  });
});

it.each(["version", "object", "client"] as const)(
  "detects a changed %s and admits only Entra-admin bearers",
  async (trigger) => {
    const objectId = (await recoveryProbe.observe()).objectId;
    await checkRecovery(db, {
      ...recoveryProbe,
      clientId: trigger === "client" ? randomUUID() : recoveryProbe.clientId,
      observe: () =>
        Promise.resolve({
          objectId: trigger === "object" ? randomUUID() : objectId,
          highest: trigger === "version" ? 5 : 0,
        }),
    });
    expect((await replica.inject(url)).json()).toMatchObject({
      mode: "recovery",
      reason:
        trigger === "version"
          ? "Azure has a newer Version (5)"
          : "Tool identity changed",
    });
    const id = randomUUID();
    await db
      .insertInto("scope_assignment")
      .values({
        tenant_id: tenantId,
        kind: "servicePrincipal",
        principal_id: id,
        scope: "instance",
        role: "admin",
        assigned_by: adminId,
      })
      .execute();
    await restartServer("replica", {
      verifyBearer: (token) =>
        Promise.resolve({
          id,
          tenantId,
          instanceAdmin: token === "entra",
          kind: "servicePrincipal",
          name: "Fixture",
          expiresAt: Date.now() / 1000 + 3600,
        }),
    });
    const get = (token: string) =>
      replica.inject({
        url: "/api/instance/tool-paths",
        headers: { authorization: "Bearer " + token },
      });
    expect((await get("database")).statusCode).toBe(403);
    expect((await get("entra")).statusCode).toBe(200);
    expect(
      (
        await replica.inject({
          url,
          method: "POST",
          payload: { reason: "manual" },
          headers: { authorization: "Bearer entra" },
        })
      ).statusCode,
    ).toBe(403);
    if (trigger !== "version")
      await expect(
        withRecoveryWrite(
          db,
          {
            kind: "overwrite",
            tenantId,
            environmentId: envId,
            resourceId: zone.managedNsgId,
            actor: {
              id,
              tenantId,
              instanceAdmin: true,
              kind: "servicePrincipal",
              expiresAt: Date.now() / 1000 + 3600,
            },
          },
          () => Promise.resolve(1),
        ),
      ).rejects.toThrow();
  },
);
