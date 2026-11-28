import { createHash, randomBytes, randomUUID } from "node:crypto";
import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { sql } from "kysely";
import { buildAppServer } from "../../../apps/server/src/http.js";
import {
  migrate,
  openDatabase,
  replaceSession,
  requireAuditRuntime,
  flushAuditStdout,
  type AuditEntry,
} from "../src/index.js";

const url = process.env.DATABASE_URL;
if (!url) throw Error("DATABASE_URL is required for audit tests.");
const suffix = randomUUID().replaceAll("-", ""),
  schema = "audit_" + suffix,
  role = "writer_" + suffix;
const origin = "https://audit.example.test",
  tenantId = "fixture";
const root = openDatabase(url, "migrate");
const scoped = new URL(url);
scoped.searchParams.set("options", "-c search_path=" + schema);
const owner = openDatabase(scoped.href, "migrate");
scoped.searchParams.set(
  "options",
  "-c default_transaction_isolation=serializable -c search_path=" +
    schema +
    " -c role=" +
    role,
);
const writer = openDatabase(scoped.href);
let app: Awaited<ReturnType<typeof buildAppServer>>;
const identifiers = { schema: sql.id(schema), role: sql.id(role) };
beforeAll(async () => {
  await root.schema.createSchema(schema).execute();
  await migrate(owner);
  await sql`create role ${identifiers.role}`.execute(root);
  await sql`grant ${identifiers.role} to current_user`.execute(root);
  await sql`grant usage on schema ${identifiers.schema} to ${identifiers.role}`.execute(
    owner,
  );
  await sql`grant select, insert on audit_entry to ${identifiers.role}`.execute(
    owner,
  );
  await sql`grant select,update(delivered) on audit_stdout to ${identifiers.role}`.execute(
    owner,
  );
  await sql`grant select,insert,update,delete on auth_session,user_preferences,login_attempt to ${identifiers.role}`.execute(
    owner,
  );
  await requireAuditRuntime(writer);
  app = await buildAppServer(undefined, {
    db: writer,
    origin,
    tenantId,
    accessContact: "",
    identityProvider: {
      authorizationUrl() {
        throw Error("Unused");
      },
      redeem() {
        throw Error("Unused");
      },
    },
  });
});
afterAll(async () => {
  await app.close();
  await writer.destroy();
  await owner.destroy();
  await root.schema.dropSchema(schema).ifExists().cascade().execute();
  await sql`drop role if exists ${identifiers.role}`.execute(root);
  await root.destroy();
});
async function session(n: number, admin = true) {
  const token = randomBytes(32).toString("base64url");
  await replaceSession(writer, undefined, {
    session_hash: createHash("sha256").update(token).digest("base64url"),
    object_id: "principal-" + String(n),
    display_name: "Operator " + String(n),
    tenant_id: tenantId,
    instance_admin: admin,
  });
  return { "__Host-nsgfw-session": token };
}
const prefs = (cookies: Record<string, string>, theme = "dark") =>
  app.inject({
    method: "PATCH",
    url: "/api/preferences",
    cookies,
    headers: { origin },
    payload: { language: "en", theme },
  });
const history = (cookies: Record<string, string>, query = "") =>
  app.inject({ url: "/api/audit-log" + query, cookies });

it("publishes concurrent REST mutations in chain order, with matching JSON lines and filters", async () => {
  const stdout = vi.spyOn(process.stdout, "write");
  try {
    const actors = await Promise.all(
      Array.from({ length: 8 }, (_, i) => session(i)),
    );
    const changes = await Promise.all(actors.map((c) => prefs(c)));
    expect(changes.map((r) => r.statusCode)).toEqual(Array(8).fill(200));
    const admin = actors[0];
    if (!admin) throw Error("Missing fixture actor");
    expect((await history({})).statusCode).toBe(401);
    expect((await history(await session(20, false))).statusCode).toBe(403);
    const all = (await history(admin)).json<{ entries: AuditEntry[] }>();
    expect(all.entries).toHaveLength(16);
    const entries = all.entries.toReversed();
    let previous: string | null = null;
    for (const [i, e] of entries.entries()) {
      expect(e.id).toBe(String(i + 1));
      expect(e.previousHash).toBe(previous);
      expect(e.scopes).toEqual(["instance"]);
      expect(e.timestamp).toBe(new Date(e.timestamp).toISOString());
      const bytes = JSON.stringify([
        "nsgfw-audit-v1",
        e.id,
        e.timestamp,
        e.tenantId,
        e.actorId,
        e.actor,
        e.kind,
        e.action,
        e.subject,
        e.reason,
        e.ticket,
        e.result,
        e.scopes,
        e.setId,
        e.previousHash,
      ]);
      previous = createHash("sha256").update(bytes).digest("hex");
      expect(e.hash).toBe(previous);
    }
    const output = stdout.mock.calls.map((c) => String(c[0])).join("");
    const lines = output
      .split("\n")
      .filter((l) => l.startsWith('{"id"'))
      .map((l) => JSON.parse(l) as AuditEntry);
    expect(lines).toEqual(entries);
    for (const actor of actors)
      expect(output).not.toContain(actor["__Host-nsgfw-session"]);
    const search = (
      await history(admin, "?kind=settings&scope=instance&q=Operator%201")
    ).json<{ entries: AuditEntry[] }>();
    expect(search.entries).toMatchObject([
      {
        actorId: "principal-1",
        action: "setPreferences",
        reason: "en / dark",
        result: "success",
      },
    ]);
    expect(
      (
        await history(
          admin,
          "?from=2000-01-01T00:00:00Z&to=2001-01-01T00:00:00Z",
        )
      ).json<{ entries: AuditEntry[] }>().entries,
    ).toEqual([]);
    expect(
      (await history(admin, "?before=" + "2")).json<{ entries: AuditEntry[] }>()
        .entries,
    ).toEqual([entries[0]]);
    expect(
      (await history(admin, "?before=9999999999999999999")).statusCode,
    ).toBe(400);
    expect((await prefs(admin)).statusCode).toBe(200);
    expect(
      (await history(admin)).json<{ entries: AuditEntry[] }>().entries,
    ).toHaveLength(16);
  } finally {
    stdout.mockRestore();
  }
});
it("rejects runtime edits, owner credentials and unauditable domain writes", async () => {
  for (const command of [
    sql`update audit_entry set reason='changed'`,
    sql`delete from audit_entry`,
    sql`truncate audit_entry`,
  ]) {
    await expect(command.execute(writer)).rejects.toMatchObject({
      code: "42501",
    });
  }
  await expect(requireAuditRuntime(owner)).rejects.toThrow("non-owner");
  const admin = await session(200);
  await sql`revoke insert on audit_entry from ${identifiers.role}`.execute(
    owner,
  );
  try {
    expect((await prefs(admin)).statusCode).toBe(500);
    expect(
      (await app.inject({ url: "/api/session", cookies: admin })).json(),
    ).toMatchObject({ preferences: { theme: "light" } });
  } finally {
    await sql`grant insert on audit_entry to ${identifiers.role}`.execute(
      owner,
    );
  }
});

it("recovers committed stdout entries when the delivery checkpoint was unavailable", async () => {
  const admin = await session(201);
  const prior = await writer
    .selectFrom("audit_stdout")
    .select("delivered")
    .executeTakeFirstOrThrow();
  await sql`revoke update(delivered) on audit_stdout from ${identifiers.role}`.execute(
    owner,
  );
  try {
    expect((await prefs(admin)).statusCode).toBe(200);
    expect(
      await writer
        .selectFrom("audit_stdout")
        .select("delivered")
        .executeTakeFirstOrThrow(),
    ).toEqual(prior);
  } finally {
    await sql`grant update(delivered) on audit_stdout to ${identifiers.role}`.execute(
      owner,
    );
  }
  const spy = vi.spyOn(process.stdout, "write");
  try {
    await flushAuditStdout(writer);
    const entries = (
      await history(admin, "?q=principal-201&kind=settings")
    ).json<{ entries: AuditEntry[] }>();
    const line = spy.mock.calls
      .map((c) => String(c[0]))
      .join("")
      .trim();
    expect(JSON.parse(line)).toEqual(entries.entries[0]);
    expect(
      await writer
        .selectFrom("audit_stdout")
        .select("delivered")
        .executeTakeFirstOrThrow(),
    ).toMatchObject({ delivered: entries.entries[0]?.id });
    spy.mockClear();
    await flushAuditStdout(writer);
    expect(spy).not.toHaveBeenCalled();
  } finally {
    spy.mockRestore();
  }
});
