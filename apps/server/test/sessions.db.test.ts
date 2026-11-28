import { createHash, randomUUID } from "node:crypto";
import { migrate, openDatabase } from "@nsgfw/db";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { buildAppServer } from "../src/http.js";
import type { IdentityProvider } from "../src/identity.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required for session tests.");
const schema = "test_" + randomUUID().replaceAll("-", "");
const owner = openDatabase(url, "migrate");
const scoped = new URL(url);
scoped.searchParams.set(
  "options",
  [scoped.searchParams.get("options"), `-c search_path=${schema}`]
    .filter(Boolean)
    .join(" "),
);
const db = openDatabase(scoped.href);
const origin = "https://console.example.test";
const tenantId = "synthetic-tenant";
const admin = {
  tenantId,
  objectId: "synthetic-admin",
  displayName: "Test Admin",
  roles: ["InstanceAdmin"],
};
const denied = {
  ...admin,
  objectId: "synthetic-visitor",
  displayName: "Test Visitor",
  roles: ["OtherRole"],
};
const challenge = (verifier: string) =>
  createHash("sha256").update(verifier).digest("base64url");
const authorizationUrl = vi.fn<IdentityProvider["authorizationUrl"]>(
  ({ state }) =>
    Promise.resolve("https://identity.example.test/authorize?state=" + state),
);
const redeem = vi.fn<IdentityProvider["redeem"]>().mockResolvedValue(admin);
const groups = vi.fn<(id: string) => Promise<string[]>>().mockResolvedValue([]);
const options = {
  db,
  origin,
  tenantId,
  accessContact: "contact@example.test",
  identityProvider: {
    authorizationUrl,
    redeem,
    directory: { groups, search: () => Promise.resolve([]) },
  },
};
let app: Awaited<ReturnType<typeof buildAppServer>>;
let created = false;

beforeAll(async () => {
  await owner.schema.createSchema(schema).execute();
  created = true;
  await migrate(db);
  app = await buildAppServer(undefined, options);
  return () => app.close();
});
afterAll(async () => {
  try {
    await db.destroy();
    if (created) await owner.schema.dropSchema(schema).cascade().execute();
  } finally {
    await owner.destroy();
  }
});

const cookie = "__Host-nsgfw-session";
const login = "__Host-nsgfw-login";
type Cookies = Record<string, string>;
const session = (cookies: Cookies = {}) =>
  app.inject({ url: "/api/session", cookies });
const defaults = { language: "en", theme: "light" };
const saved = { language: "de", theme: "dark" };
const patch = (cookies: Cookies, payload: object, headers = { origin }) =>
  app.inject({
    method: "PATCH",
    url: "/api/preferences",
    cookies,
    headers,
    payload,
  });
const logout = (
  cookies: Cookies,
  headers: Record<string, string> = { origin },
) => app.inject({ method: "POST", url: "/auth/logout", cookies, headers });

async function begin() {
  const response = await app.inject("/auth/login");
  expect(response.statusCode).toBe(302);
  expect(response.headers["set-cookie"]).toEqual(
    expect.stringContaining("Secure"),
  );
  const request = authorizationUrl.mock.lastCall?.[0];
  const browser = response.cookies.find(({ name }) => name === login)?.value;
  if (!request || !browser) throw new Error("Missing login transaction.");
  expect(request.redirectUri).toBe(origin + "/auth/callback");
  expect(
    new URL(String(response.headers.location)).searchParams.get("state"),
  ).toBe(request.state);
  return {
    browser,
    request,
    url: "/auth/callback?code=test-code&state=" + request.state,
  };
}

async function signIn(existing: Cookies = {}) {
  const flow = await begin();
  const response = await app.inject({
    url: flow.url,
    cookies: { ...existing, [login]: flow.browser },
  });
  expect(response.statusCode).toBe(302);
  expect(response.headers.location).toBe("/");
  const token = response.cookies.find(({ name }) => name === cookie);
  if (!token) throw new Error("Missing session cookie.");
  expect(token).toMatchObject({
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
    path: "/",
    maxAge: 28800,
  });
  expect(token).not.toHaveProperty("domain");
  const args = redeem.mock.lastCall?.[0];
  if (!args) throw new Error("Missing code exchange.");
  expect(args).toMatchObject({
    state: flow.request.state,
    nonce: flow.request.nonce,
    redirectUri: flow.request.redirectUri,
    code: "test-code",
  });
  expect(challenge(args.codeVerifier)).toBe(flow.request.codeChallenge);
  return { [cookie]: token.value };
}

it("persists preferences by identity, rotates a previous session and revokes it on logout", async () => {
  const anonymous = await session();
  expect(anonymous.json()).toEqual({
    status: "signed-out",
    signInAvailable: true,
  });
  expect(anonymous.headers["cache-control"]).toBe("no-store");
  const first = await signIn();
  expect((await session(first)).json()).toEqual({
    status: "signed-in",
    displayName: admin.displayName,
    role: "InstanceAdmin",
    preferences: defaults,
  });
  const preferences = await patch(first, saved);
  expect(preferences.statusCode).toBe(200);
  expect(preferences.json()).toEqual(saved);

  const second = await signIn(first);
  expect(second).not.toEqual(first);
  expect((await session(first)).json()).toEqual(anonymous.json());
  expect((await session(second)).json()).toMatchObject({ preferences: saved });
  // A separate server instance recognizes the cookie through PostgreSQL alone.
  const replica = await buildAppServer(undefined, options);
  try {
    expect(
      (await replica.inject({ url: "/api/session", cookies: second })).json(),
    ).toMatchObject({ status: "signed-in", preferences: saved });
  } finally {
    await replica.close();
  }

  expect((await logout(second)).statusCode).toBe(204);
  expect((await session(second)).json()).toEqual(anonymous.json());
  expect((await session(await signIn())).json()).toMatchObject({
    preferences: saved,
  });
});

it("applies direct and group assignments at sign-in, serializes refreshes and denies unverified memberships", async () => {
  const manager = await signIn(),
    userId = randomUUID(),
    group = randomUUID();
  const change = async (
    method: "PUT" | "DELETE",
    kind: "user" | "group",
    principalId: string,
    role?: string,
  ) =>
    app.inject({
      method,
      url: "/api/access/assignments",
      cookies: manager,
      headers: { origin },
      payload: { scope: "instance", kind, principalId, ...(role && { role }) },
    });
  expect((await change("PUT", "group", group, "approver")).statusCode).toBe(
    204,
  );
  groups.mockResolvedValueOnce([group]);
  redeem.mockResolvedValueOnce({ ...denied, objectId: userId });
  const user = await signIn();
  expect(groups).toHaveBeenLastCalledWith(userId);
  expect((await session(user)).json()).toMatchObject({ role: "approver" });
  expect(
    (await app.inject({ url: "/api/access", cookies: user })).statusCode,
  ).toBe(403);
  const expire = () =>
    db
      .updateTable("auth_session")
      .set({ group_checked_at: new Date(Date.now() - 16 * 60000) })
      .where("object_id", "=", userId)
      .execute();
  await expire();
  groups.mockRejectedValueOnce(new Error("Directory unavailable"));
  const previous = groups.mock.calls.length;
  const pair = await Promise.all([session(user), session(user)]);
  expect(pair.map((r) => r.json<{ status: string }>().status)).toEqual([
    "no-access",
    "no-access",
  ]);
  expect(groups.mock.calls.length).toBe(previous + 1);
  expect(
    (
      await db
        .selectFrom("auth_session")
        .select("group_ids")
        .where("object_id", "=", userId)
        .executeTakeFirstOrThrow()
    ).group_ids,
  ).toBeNull();
  expect((await change("PUT", "user", userId, "viewer")).statusCode).toBe(204);
  expect((await session(user)).json()).toMatchObject({ role: "viewer" });
  expect(
    (await app.inject({ url: "/api/rule-base", cookies: user })).statusCode,
  ).toBe(200);
  expect(
    (
      await app.inject({
        method: "PUT",
        url: "/api/rules/new",
        cookies: user,
        headers: { origin },
        payload: {},
      })
    ).statusCode,
  ).toBe(403);
  await expire();
  groups.mockResolvedValueOnce([]);
  expect((await session(user)).json()).toMatchObject({ role: "viewer" });
  expect(
    (
      await db
        .selectFrom("auth_session")
        .select("group_ids")
        .where("object_id", "=", userId)
        .executeTakeFirstOrThrow()
    ).group_ids,
  ).toEqual([]);
  await change("DELETE", "user", userId);
  expect((await session(user)).json()).toMatchObject({ status: "no-access" });
  await change("DELETE", "group", group);
});

it("binds a one-use login to both the browser and the state, even on concurrent callbacks", async () => {
  const flow = await begin(),
    other = await begin();
  const calls = redeem.mock.calls.length;
  for (const [url, cookies] of [
    [flow.url, {}],
    [flow.url, { [login]: other.browser }],
    [other.url, { [login]: flow.browser }],
  ] as const) {
    expect((await app.inject({ url, cookies })).statusCode).toBe(400);
  }
  expect(redeem.mock.calls).toHaveLength(calls);
  const callback = () =>
    app.inject({ url: flow.url, cookies: { [login]: flow.browser } });
  const results = await Promise.all([callback(), callback()]);
  expect(results.map((r) => r.statusCode).sort()).toEqual([302, 400]);
  expect(redeem.mock.calls).toHaveLength(calls + 1);
  expect((await callback()).statusCode).toBe(400);

  await db
    .updateTable("login_attempt")
    .set({ expires_at: new Date(0) })
    .where("browser_hash", "=", challenge(other.browser))
    .execute();
  expect(
    (await app.inject({ url: other.url, cookies: { [login]: other.browser } }))
      .statusCode,
  ).toBe(400);
  expect(redeem.mock.calls).toHaveLength(calls + 1);
});

it("only accepts the configured tenant and never exposes provider errors or roleless identities' IDs", async () => {
  for (const invalid of ["wrong-tenant", "exchange-error"]) {
    const flow = await begin();
    if (invalid === "wrong-tenant")
      redeem.mockResolvedValueOnce({ ...admin, tenantId: "another-tenant" });
    else redeem.mockRejectedValueOnce(new Error("sensitive exchange detail"));
    const response = await app.inject({
      url: flow.url,
      cookies: { [login]: flow.browser },
    });
    expect(response.statusCode).toBe(401);
    expect(
      response.cookies.find(({ name }) => name === cookie),
    ).toBeUndefined();
    expect(response.body).toBe("");
  }
  redeem.mockResolvedValueOnce(denied);
  const visitor = await signIn();
  expect((await session(visitor)).json()).toEqual({
    status: "no-access",
    displayName: denied.displayName,
    accessContact: options.accessContact,
  });
  expect((await patch(visitor, saved)).statusCode).toBe(403);
  expect((await logout(visitor)).statusCode).toBe(204);
});

it("requires a same-origin authenticated preference change and isolates users", async () => {
  redeem.mockResolvedValueOnce({ ...admin, objectId: "another-admin" });
  const credentials = await signIn();
  expect((await patch({}, saved)).statusCode).toBe(401);
  for (const untrusted of [undefined, "null", "https://other.example.test"]) {
    const headers = untrusted ? { origin: untrusted } : {};
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: "/api/preferences",
          cookies: credentials,
          payload: saved,
          headers,
        })
      ).statusCode,
    ).toBe(403);
    expect((await logout(credentials, headers)).statusCode).toBe(403);
  }
  for (const invalid of [
    {},
    { theme: "light" },
    { ...saved, language: "fr" },
    { ...saved, role: "InstanceAdmin" },
  ]) {
    expect((await patch(credentials, invalid)).statusCode).toBe(400);
  }
  expect((await session(credentials)).json()).toMatchObject({
    preferences: defaults,
  });
});

it("enforces the absolute and idle deadlines in PostgreSQL and extends only idle time on activity", async () => {
  for (const deadline of ["expires_at", "idle_until"] as const) {
    const credentials = await signIn();
    const hash = challenge(credentials[cookie]);
    const read = () =>
      db
        .selectFrom("auth_session")
        .selectAll()
        .where("session_hash", "=", hash)
        .executeTakeFirstOrThrow();
    const original = await read();
    expect(original.expires_at.getTime() - original.idle_until.getTime()).toBe(
      7 * 3600_000,
    );
    expect(
      Math.abs(original.idle_until.getTime() - Date.now() - 3600_000),
    ).toBeLessThan(10_000);
    await db
      .updateTable("auth_session")
      .set({ idle_until: new Date(Date.now() + 30_000) })
      .where("session_hash", "=", hash)
      .execute();
    expect((await session(credentials)).json()).toMatchObject({
      status: "signed-in",
    });
    const touched = await read();
    expect(touched.expires_at).toEqual(original.expires_at);
    expect(touched.idle_until.getTime()).toBeGreaterThan(Date.now() + 3500_000);
    await db
      .updateTable("auth_session")
      .set({ [deadline]: new Date(0) })
      .where("session_hash", "=", hash)
      .execute();
    expect((await patch(credentials, saved)).statusCode).toBe(401);
    expect((await session(credentials)).json()).toEqual({
      status: "signed-out",
      signInAvailable: true,
    });
  }
});
