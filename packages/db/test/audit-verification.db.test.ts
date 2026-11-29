import { checkRecovery } from "../src/index.js";
import { recoveryProbe } from "../../../scripts/test-recovery-probe.ts";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { sql } from "kysely";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AuditChainHealth, AuditEntry } from "@nsgfw/model";
import { buildAppServer } from "../../../apps/server/src/http.js";
import {
  auditHash,
  migrate,
  migrateJobQueue,
  openDatabase,
  requireAuditRuntime,
  startInstanceWorker,
  verifyAuditIfDue,
} from "../src/index.js";

vi.mock("@nsgfw/azure", () => ({}));
vi.mock("@nsgfw/git", () => ({}));

const url = process.env.DATABASE_URL;
if (!url)
  throw new Error("DATABASE_URL required for the audit collector tests.");
const root = openDatabase(url, "migrate");
const origin = "https://audit.example.test",
  tenantId = "test-tenant";
const exportPath = "/api/audit-log/export",
  healthPath = "/api/health/audit-chain",
  verifyPath = "/api/audit-log/verify";
let schema: string, role: string, ownerUrl: URL, runtimeUrl: URL;
let owner: typeof root,
  writer: typeof root,
  app: Awaited<ReturnType<typeof buildAppServer>>;
let cookies: Record<string, string>;
const groups = vi.fn<(id: string) => Promise<string[]>>();
async function login(admin: boolean, id = randomUUID()) {
  const token = randomBytes(32).toString("base64url");
  await owner
    .insertInto("user_preferences")
    .values({ tenant_id: tenantId, object_id: id })
    .execute();
  await owner
    .insertInto("auth_session")
    .values({
      session_hash: createHash("sha256").update(token).digest("base64url"),
      object_id: id,
      tenant_id: tenantId,
      display_name: "Collector fixture",
      instance_admin: admin,
    })
    .execute();
  return { "__Host-nsgfw-session": token };
}
beforeEach(async () => {
  groups.mockReset().mockResolvedValue([]);
  const suffix = randomUUID().replaceAll("-", "");
  schema = "audit_" + suffix;
  role = "verify_" + suffix;
  ownerUrl = new URL(url);
  ownerUrl.searchParams.set("options", "-c search_path=" + schema);
  owner = openDatabase(ownerUrl.href, "migrate");
  runtimeUrl = new URL(ownerUrl);
  runtimeUrl.searchParams.set(
    "options",
    "-c search_path=" + schema + " -c role=" + role,
  );
  writer = openDatabase(runtimeUrl.href);
  await root.schema.createSchema(schema).execute();
  await migrate(owner);
  await checkRecovery(owner, recoveryProbe);
  await sql`create role ${sql.id(role)}`.execute(root);
  await sql`grant ${sql.id(role)} to current_user`.execute(root);
  await sql`grant usage on schema ${sql.id(schema)} to ${sql.id(role)}`.execute(
    root,
  );
  await sql`grant select,insert on audit_entry to ${sql.id(role)}`.execute(
    owner,
  );
  await sql`grant select,update(delivered) on audit_stdout to ${sql.id(role)}`.execute(
    owner,
  );
  await sql`grant select,update(request_id, checked_at, through_id, checked, broken_id, recovery_id, anchor_id, anchor_hash) on audit_verification to ${sql.id(role)}`.execute(
    owner,
  );
  await sql`grant select,update(check_pending) on instance_recovery to ${sql.id(role)}`.execute(
    owner,
  );
  await sql`grant select,update on auth_session,user_preferences to ${sql.id(role)}`.execute(
    owner,
  );
  await sql`grant select on scope_assignment,access_scope to ${sql.id(role)}`.execute(
    owner,
  );
  await sql`grant select,update on preview_request to ${sql.id(role)}`.execute(
    owner,
  );
  // This role serves both the API and the verifier. Browser directory refreshes
  // also write bearer_membership through the auth_session trigger from 029.
  await sql`grant select,insert,delete,update(attempts) on bearer_denial to ${sql.id(role)}`.execute(
    owner,
  );
  await sql`grant select,insert(tenant_id,object_id,refresh_until),update(groups,checked_at,refresh_until)
    on bearer_membership to ${sql.id(role)}`.execute(owner);
  await requireAuditRuntime(writer, true, true);
  app = await buildAppServer(undefined, {
    db: writer,
    origin,
    tenantId,
    accessContact: "",
    identityProvider: {
      directory: { groups, search: () => Promise.resolve([]) },
      authorizationUrl: () => {
        throw Error("Unexpected sign-in");
      },
      redeem: () => {
        throw Error("Unexpected sign-in");
      },
    },
  });
  cookies = await login(true);
});
afterEach(async () => {
  await app.close();
  await writer.destroy();
  await owner.destroy();
  await root.schema
    .dropSchema(schema + "_jobs")
    .ifExists()
    .cascade()
    .execute();
  await root.schema.dropSchema(schema).ifExists().cascade().execute();
  await sql`drop role if exists ${sql.id(role)}`.execute(root);
});
afterAll(() => root.destroy());

function fixture(id: string, previousHash: string | null, kind = "settings") {
  const entry = {
    id,
    timestamp: "2026-02-19T11:22:33.456Z",
    tenantId: BigInt(id) % 2n ? tenantId : "other-tenant",
    actorId: "principal",
    actor: "Fixture",
    kind,
    action: "change",
    subject: "fixture",
    reason: "first line\nsecond line",
    ticket: null,
    setId: null,
    result: "success",
    scopes: ["instance"],
    previousHash,
  };
  return {
    ...entry,
    timestamp: new Date(entry.timestamp),
    hash: auditHash(entry),
  };
}
const get = (path: string) => app.inject({ url: path, cookies });
const verify = () =>
  app.inject({ method: "POST", url: verifyPath, cookies, headers: { origin } });
const health = async () => (await get(healthPath)).json<AuditChainHealth>();
const lines = (body: string) =>
  body
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as AuditEntry);
function signal() {
  let notify = () => {};
  const promise = new Promise<void>((resolve) => {
    notify = resolve;
  });
  return { promise, notify };
}

it("pins the committed global prefix, repeats pages and resumes after concurrent commits", async () => {
  expect((await get(exportPath)).body).toBe("");
  const first = fixture("1", null),
    second = fixture("2", first.hash),
    third = fixture("3", second.hash);
  await owner.insertInto("audit_entry").values([first, second]).execute();
  const inserted = signal(),
    release = signal();
  const append = writer.transaction().execute(async (trx) => {
    await sql`select pg_advisory_xact_lock(1314080582,65)`.execute(trx);
    await trx.insertInto("audit_entry").values(third).execute();
    inserted.notify();
    await release.promise;
  });
  await inserted.promise;
  const change = app
    .inject({
      method: "PATCH",
      url: "/api/preferences",
      cookies: await login(true),
      headers: { origin },
      payload: { language: "en", theme: "dark" },
    })
    .then((r) => r.statusCode);
  try {
    const start = await get(exportPath + "?limit=1");
    expect(start.statusCode).toBe(200);
    expect(start.headers).toMatchObject({
      "x-audit-through": "2",
      "x-audit-next": "1",
      "x-audit-has-more": "true",
    });
    expect(start.headers["content-type"]).toContain("application/x-ndjson");
    expect(lines(start.body)).toMatchObject([
      { id: "1", hash: first.hash, reason: "first line\nsecond line" },
    ]);
  } finally {
    release.notify();
    await append;
  }
  expect(await change).toBe(200);
  const resume =
    exportPath + "?limit=1&through=2&after=1&afterHash=" + first.hash;
  const last = await get(resume);
  expect(last.headers).toMatchObject({
    "x-audit-through": "2",
    "x-audit-next": "2",
    "x-audit-has-more": "false",
  });
  expect(lines(last.body)).toMatchObject([
    { id: "2", tenantId: "other-tenant", hash: second.hash },
  ]);
  expect((await get(resume)).body).toBe(last.body);
  expect(
    lines(
      (await get(exportPath + "?after=2&afterHash=" + second.hash)).body,
    ).map((e) => e.id),
  ).toEqual(["3", "4"]);
  const empty = await get(exportPath + "?after=4");
  expect(empty.body).toBe("");
  expect(empty.headers["x-audit-next"]).toBe("4");
  expect(
    (await get(exportPath + "?after=2&afterHash=" + first.hash)).statusCode,
  ).toBe(409);
  expect((await get(exportPath + "?through=5")).statusCode).toBe(409);
  for (const query of [
    "after=9223372036854775808",
    "after=-1",
    "after=1e3",
    "limit=1001",
    "limit=0",
    "through=1&after=2",
  ])
    expect((await get(exportPath + "?" + query)).statusCode).toBe(400);
});

it("requires trusted instance grants for the collector and health, and instance admin plus origin for requests", async () => {
  const id = randomUUID(),
    group = randomUUID();
  const guest = await login(false, id);
  for (const path of [exportPath, healthPath, verifyPath]) {
    const method = path === verifyPath ? "POST" : "GET";
    expect(
      (await app.inject({ method, url: path, headers: { origin } })).statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method,
          url: path,
          cookies: guest,
          headers: { origin, "x-role": "InstanceAdmin" },
        })
      ).statusCode,
    ).toBe(403);
  }
  expect(
    (
      await app.inject({
        method: "POST",
        url: verifyPath,
        cookies,
        headers: { origin: "https://other.test" },
      })
    ).statusCode,
  ).toBe(403);
  const scopedGet = (path: string) => app.inject({ url: path, cookies: guest });
  const scopedVerify = () =>
    app.inject({
      method: "POST",
      url: verifyPath,
      cookies: guest,
      headers: { origin },
    });
  const environment = randomUUID();
  await sql`insert into environment(id,tenant_id,name,scope,deployment_mode,nsg_pattern,resource_group_pattern,checked_at,next_check_at,inventory)
    values(${environment},${tenantId},'Branch','{}','ARM','test','test',now(),now(),'verified')`.execute(
    owner,
  );
  await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by)
    values(${tenantId},${"environment:" + environment},'user',${id},'admin','fixture')`.execute(
    owner,
  );
  expect((await scopedGet(exportPath)).statusCode).toBe(403);
  expect((await scopedGet(healthPath)).statusCode).toBe(403);
  expect((await scopedVerify()).statusCode).toBe(403);
  await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by)
    values(${tenantId},'instance','user',${id},'viewer','fixture'),(${tenantId},'instance','group',${group},'admin','fixture')`.execute(
    owner,
  );
  expect((await scopedGet(exportPath)).statusCode).toBe(200);
  expect((await scopedGet(healthPath)).json()).toMatchObject({
    canVerify: false,
  });
  expect((await scopedVerify()).statusCode).toBe(403);
  const expire = () =>
    sql`update auth_session set group_checked_at=now()-interval '16 minutes' where object_id=${id}`.execute(
      owner,
    );
  await expire();
  groups.mockResolvedValueOnce([group]);
  expect((await scopedGet(healthPath)).json()).toMatchObject({
    canVerify: true,
  });
  expect((await scopedVerify()).statusCode).toBe(202);
  await expire();
  groups.mockRejectedValueOnce(new Error("Directory unavailable"));
  expect((await scopedVerify()).statusCode).toBe(403);
  expect((await scopedGet(exportPath)).statusCode).toBe(200);
  expect(await health()).toMatchObject({
    pending: true,
    status: "unverified",
  });
});

it("round-trips large decimal positions and detects gaps and invalid recovery links", async () => {
  const first = fixture("1", null);
  const high = fixture("9007199254740993", first.hash);
  await owner.insertInto("audit_entry").values([first, high]).execute();
  const response = await get(
    exportPath + "?after=9007199254740992&through=9007199254740993",
  );
  expect(response.headers["x-audit-next"]).toBe(high.id);
  expect(lines(response.body)).toMatchObject([{ id: high.id }]);
  await verifyAuditIfDue(writer);
  expect(await health()).toMatchObject({
    status: "broken",
    brokenId: high.id,
    through: high.id,
    checked: "2",
  });
  // A self-consistent entry linked to a different predecessor is still broken.
  // Build a reordered synthetic chain with valid FKs using INSERTs alone.
  const third = fixture("3", high.hash),
    second = fixture("2", third.hash, "recovery");
  await owner.insertInto("audit_entry").values([third, second]).execute();
  expect((await verify()).statusCode).toBe(202);
  await verifyAuditIfDue(writer);
  expect(await health()).toMatchObject({
    status: "broken",
    brokenId: "2",
    recoveryId: null,
  });
});

it("retains evidence when the stored prefix ends early or no longer matches its verified tail", async () => {
  const first = fixture("1", null),
    second = fixture("2", first.hash);
  await owner.insertInto("audit_entry").values(first).execute();
  // Restore the checkpoint from the two-entry fixture against its shorter copy.
  await owner
    .updateTable("audit_verification")
    .set({
      through_id: "2",
      anchor_id: "2",
      anchor_hash: second.hash,
    })
    .execute();
  await verifyAuditIfDue(writer);
  expect(await health()).toMatchObject({
    status: "broken",
    through: "2",
    checked: "1",
    brokenId: "2",
  });
  expect((await verify()).statusCode).toBe(202);
  await verifyAuditIfDue(writer);
  expect(await health()).toMatchObject({ status: "broken", brokenId: "2" });
  const different = fixture("2", first.hash, "access");
  await owner.insertInto("audit_entry").values(different).execute();
  expect((await verify()).statusCode).toBe(202);
  await verifyAuditIfDue(writer);
  expect(await health()).toMatchObject({
    status: "broken",
    checked: "2",
    brokenId: "2",
  });
  expect(lines((await get(exportPath)).body).map((e) => e.id)).toEqual([
    "1",
    "2",
  ]);
});

it("retries failed publication and preserves a newer request and tail while finishing a scan", async () => {
  expect((await verify()).statusCode).toBe(202);
  await sql`revoke update(checked_at) on audit_verification from ${sql.id(role)}`.execute(
    owner,
  );
  await expect(requireAuditRuntime(writer, true, true)).rejects.toThrow();
  await expect(verifyAuditIfDue(writer)).rejects.toMatchObject({
    code: "42501",
  });
  expect(await health()).toMatchObject({
    status: "unverified",
    pending: true,
    checkedAt: null,
  });
  await sql`grant update(checked_at) on audit_verification to ${sql.id(role)}`.execute(
    owner,
  );
  const first = fixture("1", null);
  await owner.insertInto("audit_entry").values(first).execute();
  let scan: Promise<void> | undefined;
  await owner.transaction().execute(async (trx) => {
    const { pid } = await trx
      .selectFrom("audit_verification")
      .select(sql<number>`pg_backend_pid()`.as("pid"))
      .forUpdate()
      .executeTakeFirstOrThrow();
    scan = verifyAuditIfDue(writer);
    await vi.waitFor(
      async () => {
        const { rows } = await sql<{
          waiting: boolean;
        }>`select exists(select from pg_stat_activity a where ${pid} = any(pg_blocking_pids(a.pid))) as waiting`.execute(
          owner,
        );
        expect(rows[0]?.waiting).toBe(true);
      },
      { timeout: 2000, interval: 20 },
    );
    const second = fixture("2", first.hash);
    await trx
      .insertInto("audit_entry")
      .values({
        ...second,
        timestamp: sql<Date>`'2026-02-19T11:22:33.456123Z'::timestamptz`,
      })
      .execute();
    await trx
      .updateTable("audit_verification")
      .set({ request_id: randomUUID() })
      .execute();
  });
  await scan;
  expect(await health()).toMatchObject({
    status: "intact",
    through: "1",
    checked: "1",
    pending: true,
  });
  await verifyAuditIfDue(writer);
  expect(await health()).toMatchObject({
    status: "broken",
    brokenId: "2",
    through: "2",
    checked: "2",
    pending: false,
  });
});

it("runs daily and requested full checks via pg-boss, preserves a queued run across restart and reports corruption", async () => {
  let tail = fixture("1", null);
  const rows = [tail];
  for (let i = 2; i <= 505; i++) {
    tail = fixture(String(i), tail.hash, i === 500 ? "recovery" : "settings");
    rows.push(tail);
  }
  await owner.insertInto("audit_entry").values(rows).execute();
  const jobs = schema + "_jobs";
  await migrateJobQueue(ownerUrl.href, jobs);
  // Apply the release worker grants to the isolated job schema and NOLOGIN role.
  const grants = await readFile(
    new URL("../../../scripts/grant-pgboss-runtime.sql", import.meta.url),
    "utf8",
  );
  await sql
    .raw(
      grants
        .replace(/^\\set .*$/m, "")
        .replaceAll("pgboss", jobs)
        .replaceAll(':"runtime_role"', role),
    )
    .execute(owner);
  const start = () =>
    startInstanceWorker(
      runtimeUrl.href,
      {
        permissions: () => Promise.resolve(),
        auditVerification: () => verifyAuditIfDue(writer),
      },
      jobs,
    );
  let stop = await start();
  try {
    await vi.waitFor(
      async () => {
        expect(await health()).toMatchObject({
          status: "intact",
          through: "505",
          checked: "505",
          recoveryId: "500",
        });
      },
      { timeout: 15000, interval: 100 },
    );
    await stop();
    const bad = fixture("506", tail.hash);
    await owner
      .insertInto("audit_entry")
      .values({ ...bad, reason: "changed synthetic payload" })
      .execute();
    await verifyAuditIfDue(writer);
    expect(await health()).toMatchObject({ status: "intact", through: "505" });
    const queued = await verify();
    expect(queued.statusCode).toBe(202);
    expect(queued.headers.location).toBe(healthPath);
    expect(await health()).toMatchObject({ pending: true, status: "intact" });
    stop = await start();
    await vi.waitFor(
      async () => {
        expect(await health()).toMatchObject({
          pending: false,
          status: "broken",
          brokenId: "506",
          through: "506",
          checked: "506",
        });
      },
      { timeout: 15000, interval: 100 },
    );
    // Advance the persisted due date, then let an actual cron tick dispatch
    // the daily scan with no admin request and no worker restart.
    const yesterday = new Date(Date.now() - 86400000);
    await owner
      .updateTable("audit_verification")
      .set({ checked_at: yesterday })
      .execute();
    await vi.waitFor(
      async () => {
        const result = await health();
        expect(result.checkedAt).not.toBe(yesterday.toISOString());
        expect(result).toMatchObject({
          pending: false,
          status: "broken",
          brokenId: "506",
        });
      },
      { timeout: 100000, interval: 500 },
    );
  } finally {
    await stop();
  }
}, 140000);
