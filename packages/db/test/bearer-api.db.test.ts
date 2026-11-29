import { checkRecovery } from "../src/index.js";
import { recoveryProbe } from "../../../scripts/test-recovery-probe.ts";
import {
  createHash,
  randomBytes,
  generateKeyPairSync,
  randomUUID,
  sign,
} from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  auditHash,
  flushBearerDenials,
  lockAccess,
  scopedRead,
  migrate,
  openDatabase,
  replaceSession,
} from "../src/index.js";
import { buildAppServer } from "../../../apps/server/src/http.js";
import { seedCoverage, homeVnet } from "../../../e2e/coverage-fixture.js";
import { zoneSchema } from "@nsgfw/model";
import type { RuleWorkspace } from "../../../apps/web/src/rule-api.js";
import { entraBearerVerifier } from "../../../apps/server/src/bearer.js";

vi.mock("@nsgfw/azure", () => ({}));
vi.mock("@nsgfw/git", () => ({}));
const tenantId = randomUUID(),
  clientId = randomUUID(),
  appId = randomUUID(),
  group = randomUUID();
const issuer = "https://issuer.example.test/v2.0";
const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
const now = Math.floor(Date.now() / 1000);
function signed(
  id: string,
  claims: Record<string, unknown> = {},
  key = privateKey,
) {
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const body = [
    encode({ alg: "RS256" }),
    encode({
      iss: issuer,
      aud: clientId,
      tid: tenantId,
      azp: appId,
      oid: id,
      ver: "2.0",
      iat: now,
      nbf: now - 1,
      exp: now + 600,
      ...claims,
    }),
  ].join(".");
  return (
    body + "." + sign("sha256", Buffer.from(body), key).toString("base64url")
  );
}

const schema = "bearer_" + randomUUID().replaceAll("-", "");
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl)
  throw new Error("Local DATABASE_URL required for bearer tests");
const url = new URL(databaseUrl);
const root = openDatabase(url.href, "migrate");
url.searchParams.set("options", "-c search_path=" + schema);
const db = openDatabase(url.href),
  secondary = openDatabase(url.href);
const apps: Awaited<ReturnType<typeof buildAppServer>>[] = [];
const origins: string[] = [];
const members = new Map<string, string[]>();
const groups = vi.fn((id: string) => Promise.resolve(members.get(id) ?? []));
beforeAll(async () => {
  await root.schema.createSchema(schema).execute();
  await migrate(db);
  await checkRecovery(db, recoveryProbe);
  for (const pool of [db, secondary]) {
    const server = await buildAppServer(undefined, {
      db: pool,
      origin: "https://console.example.test",
      tenantId,
      accessContact: "",
      azure: {
        verifySubscription: () =>
          Promise.reject(new Error("Unexpected inventory read")),
        groupInventory: () =>
          Promise.reject(new Error("Unexpected group read")),
        permissions: () =>
          Promise.reject(new Error("Unexpected permission read")),
      },
      verifyBearer: entraBearerVerifier(tenantId, clientId, issuer, () =>
        Promise.resolve(publicKey),
      ),
      identityProvider: {
        authorizationUrl: () => {
          throw Error("unexpected login");
        },
        redeem: () => {
          throw Error("unexpected login");
        },
        directory: { groups, search: () => Promise.resolve([]) },
      },
    });
    apps.push(server);
    origins.push(await server.listen({ port: 0, host: "127.0.0.1" }));
  }
});
afterAll(async () => {
  for (const server of apps) await server.close();
  await Promise.all([db.destroy(), secondary.destroy()]);
  await root.schema.dropSchema(schema).ifExists().cascade().execute();
  await root.destroy();
});
function call(
  token: string,
  path = "/api/rule-base",
  replica = 0,
  method = "GET",
  body?: unknown,
) {
  return fetch(new URL(path, origins[replica]), {
    method,
    headers: {
      authorization: "Bearer " + token,
      ...(body !== undefined && { "content-type": "application/json" }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
}
function signal() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function grant(
  id: string,
  kind: string,
  role: string,
  scope = "instance",
) {
  await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by)
    values(${tenantId},${scope},${kind},${id}::uuid,${role},'fixture')`.execute(
    db,
  );
}
it("publishes the registered script operations and cookie-only operations", async () => {
  const response = await fetch(new URL("/api/openapi.json", origins[0]));
  expect(response.status).toBe(200);
  const doc: unknown = await response.json();
  expect(doc).toHaveProperty(
    [
      "paths",
      "/api/rule-base",
      "get",
      "responses",
      "200",
      "content",
      "application/json",
      "schema",
      "required",
    ],
    expect.arrayContaining(["token", "rules", "changeSet"]),
  );
  expect(doc).toHaveProperty(
    ["paths", "/api/zones/{id}/flows", "get", "parameters"],
    expect.arrayContaining([
      {
        name: "id",
        in: "path",
        required: true,
        schema: { type: "string" },
      },
      {
        name: "direction",
        in: "query",
        required: false,
        schema: {
          type: "string",
          enum: ["inbound", "outbound"],
          default: "inbound",
        },
      },
      expect.objectContaining({
        name: "days",
        in: "query",
        required: false,
        schema: { type: "string", enum: ["1", "7", "30"], default: "1" },
      }),
    ]),
  );
  expect(doc).toMatchObject({
    openapi: "3.1.0",
    security: [{ bearer: [] }, { session: [] }],
    paths: {
      "/api/zones": {
        get: {
          responses: {
            "200": {
              content: {
                "application/json": {
                  schema: {
                    type: "array",
                    items: { properties: { subnets: { type: "array" } } },
                  },
                },
              },
            },
          },
        },
      },
      "/api/zones/{id}/rules": {
        get: {
          responses: {
            "200": {
              content: {
                "application/json": {
                  schema: {
                    properties: {
                      zone: { type: "object" },
                      version: { type: "integer" },
                      rules: { type: "array" },
                      directions: {
                        anyOf: [{ type: "null" }, { type: "object" }],
                      },
                    },
                  },
                },
              },
            },
            "404": {},
          },
        },
      },
      "/api/zones/{id}/flows": {
        get: {
          responses: {
            "200": {
              content: {
                "application/json": {
                  schema: {
                    oneOf: [
                      {
                        properties: {
                          status: { enum: ["ready"] },
                          newest: { type: ["string", "null"] },
                          rows: {
                            items: {
                              properties: {
                                decider: {
                                  oneOf: [
                                    {
                                      required: [
                                        "kind",
                                        "id",
                                        "name",
                                        "number",
                                        "emittedName",
                                      ],
                                    },
                                    { required: ["kind", "element"] },
                                    { required: ["kind"] },
                                  ],
                                },
                                port: { type: ["integer", "null"] },
                                layer: { enum: ["nic", "avnm", null] },
                              },
                            },
                          },
                        },
                      },
                      { properties: { status: { enum: ["noAccess"] } } },
                      { properties: { status: { enum: ["unconfigured"] } } },
                    ],
                  },
                },
              },
            },
            "400": {},
            "404": { description: "Zone absent or outside the granted Scope" },
            "409": {},
            "429": {
              headers: { "Retry-After": { schema: { type: "integer" } } },
              content: {
                "application/json": {
                  schema: { properties: { status: { enum: ["busy"] } } },
                },
              },
            },
            "503": {
              content: {
                "application/json": {
                  schema: { properties: { status: { enum: ["unavailable"] } } },
                },
              },
            },
          },
        },
      },
      "/api/zones/{id}/removal": {
        get: {
          responses: {
            "200": {
              content: {
                "application/json": {
                  schema: { required: ["token", "gateway", "rules", "groups"] },
                },
              },
            },
            "404": {},
            "409": {},
          },
        },
        post: {
          requestBody: {
            content: {
              "application/json": {
                schema: { required: ["token", "removeReferences"] },
              },
            },
          },
          responses: {
            "204": {},
            "404": {},
            "409": {},
            "422": {
              content: {
                "application/json": {
                  schema: {
                    oneOf: [
                      { required: ["token", "gateway", "rules", "groups"] },
                      { required: ["reason", "id"] },
                    ],
                  },
                },
              },
            },
          },
        },
      },
      "/api/access/assignments": {
        put: { security: [{ session: [] }], responses: { "428": {} } },
        delete: { security: [{ session: [] }], responses: { "428": {} } },
      },
      "/api/instance/approval": {
        put: { security: [{ session: [] }], responses: { "428": {} } },
      },
      "/api/instance/tool-paths": {
        get: { responses: { "200": {} } },
        put: { requestBody: { required: true } },
      },
      "/api/rules/{id}": { put: { requestBody: { required: true } } },
      "/api/objects/{collection}/{id}": {
        put: {
          requestBody: {
            content: {
              "application/json": {
                schema: { required: ["token", "verb", "object"] },
              },
            },
          },
        },
        delete: {
          requestBody: {
            content: {
              "application/json": { schema: { required: ["token"] } },
            },
          },
        },
      },
      "/api/audit-log/export": {
        get: {
          responses: { "200": { content: { "application/x-ndjson": {} } } },
        },
      },
      "/api/rule-base": {
        get: {
          responses: {
            "200": {
              content: {
                "application/json": {
                  schema: {
                    properties: {
                      token: { type: "string" },
                      rules: { type: "array" },
                    },
                  },
                },
              },
            },
            "429": { headers: { "Retry-After": {} } },
          },
        },
      },
      "/api/environments/{id}/flush-connection": {
        put: {
          requestBody: {
            content: {
              "application/json": { schema: { required: ["flushConnection"] } },
            },
          },
          responses: { "204": {} },
        },
      },
    },
  });
});
it("rejects invalid claims and signatures before resolving a principal", async () => {
  const id = randomUUID();
  const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  const claims = { scp: "access_as_user" };
  const invalid = [
    ...[
      { aud: randomUUID() },
      { iss: issuer + "/other" },
      { tid: randomUUID() },
      { exp: now - 1 },
      { nbf: now + 120 },
      { iat: now + 120 },
      { scp: "wrong_scope" },
      { scp: undefined, roles: ["InstanceAdmin"] },
      { idtyp: "app" },
      { oid: undefined },
      { azp: undefined },
      { ver: "1.0" },
    ].map((change) => signed(id, { ...claims, ...change })),
    signed(id, claims, other),
  ];
  for (const token of invalid) {
    const response = await call(token);
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
  }
  expect(groups).not.toHaveBeenCalledWith(id, expect.anything());
});
it("reads only granted committed Zones from the Overview and detail across replicas", async () => {
  const environmentId = randomUUID(),
    subscription = "/subscriptions/" + randomUUID(),
    vnetId =
      subscription +
      "/resourcegroups/net/providers/microsoft.network/virtualnetworks/spoke";
  await db
    .insertInto("environment")
    .values({
      id: environmentId,
      name: "Published network",
      tenant_id: tenantId,
      scope: JSON.stringify({ kind: "subscriptions", subscriptionIds: [] }),
      deployment_mode: "ARM",
      nsg_pattern: "safe",
      resource_group_pattern: "fixture",
      inventory: "verified",
      checked_at: new Date(),
      next_check_at: new Date(),
    })
    .execute();
  await db
    .insertInto("environment_member")
    .values({ environment_id: environmentId, resource: subscription })
    .execute();
  const published = [randomUUID(), randomUUID()] as const;
  for (const id of published) {
    const zone = {
      id,
      name: "Zone " + id,
      environmentId,
      vnetId,
      subnetId: vnetId + "/subnets/" + id,
      managedNsgId: "nsg-" + id,
      prefixes: ["10.0.0.0/24"],
      settings: {
        egressPosture: "strict",
        extraPrefixes: [],
        inheritedDefaults: {
          inboundFromVirtualNetwork: false,
          outboundToVirtualNetwork: false,
          outboundToInternet: false,
        },
      },
    };
    await db
      .insertInto("rule_base_value")
      .values({
        kind: "zone",
        id,
        value: JSON.stringify(zone),
        first_version: 0,
        end_version: null,
      })
      .execute();
  }
  const user = randomUUID(),
    workload = randomUUID();
  await grant(user, "user", "viewer", "environment:" + environmentId);
  await grant(workload, "servicePrincipal", "viewer", "zone:" + published[0]);
  const delegated = signed(user, { scp: "access_as_user" }),
    collector = signed(workload, { idtyp: "app" });
  async function overviewIds(token: string) {
    const r = await call(token, "/api/zones", 1);
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    const body = (await r.json()) as { subnets: { zoneId: string }[] }[];
    return body
      .flatMap((environment) => environment.subnets.map((s) => s.zoneId))
      .sort();
  }
  expect(await overviewIds(delegated)).toEqual([...published].sort());
  expect(await overviewIds(collector)).toEqual([published[0]]);
  const path = (id: string) => "/api/zones/" + id + "/rules";
  const allowed = await call(collector, path(published[0]));
  expect(allowed.status).toBe(200);
  expect(await allowed.json()).toMatchObject({
    zone: { id: published[0] },
    version: 0,
    directions: null,
    rules: [],
  });
  expect((await call(collector, path(published[1]), 1)).status).toBe(404);
  expect((await call(collector, path(randomUUID()))).status).toBe(404);
  expect((await call(delegated, path(published[1]))).status).toBe(200);
  expect(
    (await call(collector, "/api/environments/" + environmentId + "/inventory"))
      .status,
  ).toBe(403);
  await sql`delete from scope_assignment where principal_id=${workload}::uuid`.execute(
    db,
  );
  expect((await call(collector, path(published[0]), 1)).status).toBe(403);
});
it("resolves current direct and transitive grants for users and workload identities", async () => {
  const id = randomUUID(),
    workload = randomUUID(),
    env = randomUUID();
  members.set(id, [group]);
  await db
    .insertInto("environment")
    .values({
      id: env,
      name: "Fixture",
      tenant_id: tenantId,
      scope: JSON.stringify({ kind: "subscriptions", subscriptionIds: [] }),
      deployment_mode: "ARM",
      nsg_pattern: "safe",
      resource_group_pattern: "test",
      inventory: "verified",
      checked_at: new Date(),
      next_check_at: new Date(),
    })
    .execute();
  await grant(group, "group", "editor", "environment:" + env);
  const delegated = signed(id, { scp: "access_as_user" }),
    app = signed(workload, { idtyp: "app" });
  expect(
    (await call(delegated, "/api/change-sets/current/conflicts")).status,
  ).toBe(200);
  expect(
    (
      await call(
        delegated,
        "/api/change-sets/current/conflicts/" + randomUUID(),
        0,
        "POST",
        { token: "no-current-draft", revision: 1, choice: "theirs" },
      )
    ).status,
  ).toBe(404);
  const view = await call(delegated);
  expect(view.status).toBe(200);
  const { token } = (await view.json()) as { token: string };
  expect(
    (
      await call(delegated, "/api/rules/r1", 0, "PUT", {
        token,
        verb: "create",
        rule: {
          id: "r1",
          name: "Fixture",
          enabled: true,
          source: ["builtin:any-address"],
          destination: ["builtin:any-address"],
          service: ["builtin:any-service"],
          action: "allow",
          comment: "",
          ticketReference: "",
          owner: { kind: "group", id: "test" },
        },
      })
    ).status,
  ).toBe(200);
  expect((await call(delegated, "/api/audit-log/export")).status).toBe(403);
  members.set(workload, [group]);
  expect((await call(app, "/api/zones")).status).toBe(200);
  await sql`insert into rule_expiry_notice(tenant_id,rule_id,expiry_date,kind,audience,recipient_id)
    values (${tenantId},'own','2027-01-01','upcoming','user',${id}),
      (${tenantId},'group','2027-01-01','upcoming','group',${group}),
      (${tenantId},'person','2027-01-01','upcoming','user',${workload})`.execute(
    db,
  );
  async function notices(token: string) {
    const response = await call(token, "/api/me/rule-expiry");
    expect(response.status).toBe(200);
    return ((await response.json()) as { ruleId: string }[]).map(
      (n) => n.ruleId,
    );
  }
  expect(await notices(delegated)).toEqual(["group", "own"]);
  expect(await notices(app)).toEqual(["group"]);
  expect((await call(app, "/api/instance/rule-expiry")).status).toBe(403);
  expect((await call(app, "/api/me/rule-expiry/proposals")).status).toBe(200);
  expect(
    (
      await call(
        app,
        "/api/instance/rule-expiry/" + randomUUID() + "/claim",
        0,
        "POST",
      )
    ).status,
  ).toBe(404);

  expect((await call(app, "/api/audit-log/export")).status).toBe(403);
  await grant(workload, "servicePrincipal", "viewer");
  const page = await call(app, "/api/audit-log/export");
  expect(page.status).toBe(200);
  expect(page.headers.get("content-type")).toContain("application/x-ndjson");
  const flushPath = "/api/environments/" + env + "/flush-connection";
  expect(
    (await call(app, flushPath, 1, "PUT", { flushConnection: true })).status,
  ).toBe(403);
  const adminId = randomUUID();
  await grant(adminId, "servicePrincipal", "admin");
  const changed = await call(
    signed(adminId, { idtyp: "app" }),
    flushPath,
    1,
    "PUT",
    { flushConnection: true },
  );
  expect(changed.status).toBe(204);
  const persisted = await db
    .selectFrom("environment")
    .select("flush_connection")
    .where("id", "=", env)
    .executeTakeFirstOrThrow();
  expect(persisted.flush_connection).toBe(true);
  await sql`delete from scope_assignment where principal_id=${group}::uuid`.execute(
    db,
  );
  expect((await call(delegated)).status).toBe(403);
  expect(
    await db.selectFrom("auth_session").selectAll().execute(),
  ).toHaveLength(0);
});
it("folds no-Role retries across replicas, applies new grants immediately and preserves the chain", async () => {
  const id = randomUUID(),
    token = signed(id, { idtyp: "app" });
  // The directory can succeed after the database statement timeout. Waiters must
  // release their connections so an unrelated request can still finish.
  const started = signal();
  const release = signal();
  groups.mockImplementationOnce(async () => {
    started.resolve();
    await release.promise;
    return [];
  });
  const first = call(token, "/api/audit-log/export");
  await started.promise;
  const waiting = Promise.all(
    Array.from({ length: 23 }, (_, i) =>
      call(token, "/api/audit-log/export", i % 2),
    ),
  );
  try {
    const other = randomUUID();
    await grant(other, "servicePrincipal", "viewer");
    expect(
      (await call(signed(other, { idtyp: "app" }), "/api/audit-log/export"))
        .status,
    ).toBe(200);
    await delay(3500);
  } finally {
    release.resolve();
  }
  const responses = [await first, ...(await waiting)];
  const counters = async () =>
    (
      await sql<{ attempts: number }>`select attempts::int from bearer_denial
        where tenant_id=${tenantId} and object_id=${id}::uuid order by hour`.execute(
        db,
      )
    ).rows.map(({ attempts }) => attempts);
  const buckets = await counters();
  expect(buckets.reduce((sum, count) => sum + count, 0)).toBe(24);
  // A real UTC rollover can split the burst. Each hour has its own allowance.
  const allowed = buckets.reduce((sum, count) => sum + Math.min(count, 5), 0);
  expect(responses.filter((r) => r.status === 403)).toHaveLength(allowed);
  expect(responses.filter((r) => r.status === 429)).toHaveLength(24 - allowed);
  expect(
    Number(responses.find((r) => r.status === 429)?.headers.get("Retry-After")),
  ).toBeGreaterThan(0);
  expect(groups.mock.calls.filter(([who]) => who === id)).toHaveLength(1);
  await grant(id, "servicePrincipal", "viewer");
  expect((await call(token, "/api/audit-log/export")).status).toBe(200);
  expect(await counters()).toEqual(buckets);
  await sql`delete from scope_assignment where principal_id=${id}::uuid`.execute(
    db,
  );
  const denied = await call(token, "/api/zones", 1);
  const actual = await counters();
  expect(actual.reduce((sum, count) => sum + count, 0)).toBe(25);
  expect(denied.status).toBe((actual.at(-1) ?? 0) > 5 ? 429 : 403);
  const log = () =>
    db.selectFrom("audit_entry").selectAll().orderBy("id").execute();
  // This scenario owns the audit assertions. Earlier HTTP cases can leave
  // unrelated counters in this file's shared schema on either side of UTC rollover.
  await sql`delete from bearer_denial where (tenant_id, object_id) <> (${tenantId}, ${id}::uuid)`.execute(
    db,
  );
  // Keep the real attempts in a bucket that stays open even if UTC rolls over
  // between statements. Move that same bucket to a reliably closed hour below.
  await sql`with attempts as (
      delete from bearer_denial where tenant_id=${tenantId} and object_id=${id}::uuid
      returning attempts
    )
    insert into bearer_denial (hour,tenant_id,object_id,attempts)
    select date_trunc('hour',statement_timestamp(),'UTC')+interval '1 hour',
      ${tenantId},${id}::uuid,sum(attempts)::bigint from attempts`.execute(db);
  const previous = await log();
  await flushBearerDenials(db);
  expect(await log()).toEqual(previous);
  expect(await counters()).toEqual([25]);
  const {
    rows: [closed],
  } = await sql<{ hour: Date }>`update bearer_denial
    set hour=date_trunc('hour',statement_timestamp(),'UTC')-interval '1 hour'
    where tenant_id=${tenantId} and object_id=${id}::uuid returning hour`.execute(
    db,
  );
  if (!closed) throw Error("Missing closed denial bucket");
  // A failed audit append must also roll back removal of the closed counter.
  await sql`alter table audit_entry add constraint fixture_pause_fold check(action <> 'bearerNoRole')`.execute(
    db,
  );
  await expect(flushBearerDenials(db)).rejects.toThrow();
  expect(await log()).toEqual(previous);
  expect(await counters()).toEqual([25]);
  await sql`alter table audit_entry drop constraint fixture_pause_fold`.execute(
    db,
  );
  await Promise.all([flushBearerDenials(db), flushBearerDenials(secondary)]);
  const entries = await log();
  expect(entries).toHaveLength(previous.length + 1);
  expect(await counters()).toEqual([]);
  await flushBearerDenials(db);
  expect(await log()).toEqual(entries);
  expect(entries.slice(0, -1)).toEqual(previous);
  const last = entries.at(-1);
  if (!last) throw Error("Missing folded entry");
  expect(last).toMatchObject({
    action: "bearerNoRole",
    actorId: id,
    previousHash: previous.at(-1)?.hash ?? null,
  });
  expect(last.reason).toBe(
    `25 denied requests during the UTC hour starting ${closed.hour.toISOString()}`,
  );
  expect(last.hash).toBe(
    auditHash({ ...last, timestamp: last.timestamp.toISOString() }),
  );
}, 15000);
it("keeps browser-only actions closed to a signed InstanceAdmin, even with the console Origin", async () => {
  const token = signed(randomUUID(), {
    idtyp: "app",
    roles: ["InstanceAdmin"],
  });
  const path = "/api/instance/tool-paths";
  const additions = [
    {
      source: { address: "192.0.2.0/24" },
      destination: { address: "198.51.100.53" },
      protocol: "udp",
      port: 53,
    },
  ];
  const saved = await call(token, path, 0, "PUT", { revision: 0, additions });
  expect(saved.status).toBe(200);
  expect(await (await call(token, path, 1)).json()).toMatchObject({
    revision: 1,
    additions,
  });
  expect((await call(token, "/api/audit-log/verify", 0, "POST")).status).toBe(
    202,
  );
  const cookie = randomBytes(32).toString("base64url");
  await replaceSession(db, undefined, {
    session_hash: createHash("sha256").update(cookie).digest("base64url"),
    tenant_id: tenantId,
    object_id: randomUUID(),
    instance_admin: true,
    display_name: "Session administrator",
  });
  const collector = new URL("/api/audit-log/export", origins[0]);
  const cookieHeader = "__Host-nsgfw-session=" + cookie;
  expect(
    (await fetch(collector, { headers: { cookie: cookieHeader } })).status,
  ).toBe(200);
  expect(
    (
      await fetch(collector, {
        headers: { cookie: cookieHeader, authorization: "Bearer invalid" },
      })
    ).status,
  ).toBe(401);
  expect(
    (
      await fetch(collector, {
        headers: {
          cookie: cookieHeader,
          authorization: "Bearer " + signed(randomUUID(), { idtyp: "app" }),
        },
      })
    ).status,
  ).toBe(403);
  for (const [path, method] of [
    ["/api/instance/approval", "PUT"],
    ["/api/access/assignments", "DELETE"],
    ["/api/preferences", "PATCH"],
  ] as const) {
    const response = await fetch(new URL(path, origins[0]), {
      method,
      headers: {
        authorization: "Bearer " + token,
        origin: "https://console.example.test",
        cookie: cookieHeader,
      },
    });
    expect(response.status).toBe(403);
  }
});

it("recovers an expired refresh lease and fences a late result after directory failure", async () => {
  const id = randomUUID(),
    groupId = randomUUID(),
    token = signed(id, { scp: "access_as_user" });
  await grant(groupId, "group", "viewer");
  members.set(id, [groupId]);
  expect((await call(token)).status).toBe(200);
  await sql`update bearer_membership set checked_at=now()-interval '16 minutes' where object_id=${id}::uuid`.execute(
    db,
  );
  const started = signal(),
    release = signal();
  groups.mockImplementationOnce(async () => {
    started.resolve();
    await release.promise;
    return [groupId];
  });
  const late = call(token);
  await started.promise;
  try {
    await sql`update bearer_membership set refresh_until=now()-interval '1 second' where object_id=${id}::uuid`.execute(
      db,
    );
    groups.mockRejectedValueOnce(new Error("directory unavailable"));
    expect((await call(token, "/api/rule-base", 1)).status).toBe(403);
  } finally {
    release.resolve();
  }
  expect((await late).status).toBe(403);
  await grant(id, "user", "viewer");
  expect((await call(token)).status).toBe(200);
  expect(groups.mock.calls.filter(([who]) => who === id)).toHaveLength(3);
  await sql`update bearer_membership set checked_at=now()-interval '31 seconds' where object_id=${id}::uuid`.execute(
    db,
  );
  await sql`delete from scope_assignment where principal_id=${id}::uuid`.execute(
    db,
  );
  expect((await call(token)).status).toBe(200);
  expect(groups.mock.calls.filter(([who]) => who === id)).toHaveLength(4);
});

it("projects cross-Zone draft overlap only for its script author and rechecks a queued read after revocation", async () => {
  const env = randomUUID(),
    service = randomUUID(),
    reader = randomUUID();
  await db
    .insertInto("environment")
    .values({
      id: env,
      name: "Coverage fixture",
      tenant_id: tenantId,
      scope: JSON.stringify({ kind: "subscriptions", subscriptionIds: [] }),
      deployment_mode: "ARM",
      nsg_pattern: "safe",
      resource_group_pattern: "fixture",
      inventory: "verified",
      checked_at: new Date(),
      next_check_at: new Date(),
    })
    .execute();
  const home = zoneSchema.parse({
    id: "script-home",
    name: "Home",
    environmentId: env,
    vnetId: homeVnet,
    subnetId: "subnet-home",
    managedNsgId: "nsg-script-home",
    prefixes: ["10.0.0.0/24"],
    settings: {
      egressPosture: "strict",
      extraPrefixes: [],
      inheritedDefaults: {
        inboundFromVirtualNetwork: false,
        outboundToVirtualNetwork: false,
        outboundToInternet: false,
      },
    },
  });
  await db
    .insertInto("rule_base_value")
    .values({
      id: home.id,
      kind: "zone",
      first_version: 0,
      end_version: null,
      value: JSON.stringify(home),
    })
    .execute();
  const remote = await seedCoverage(db, home);
  await grant(service, "servicePrincipal", "editor", "zone:" + home.id);
  await grant(reader, "user", "viewer", "zone:" + home.id);
  const script = signed(service, { idtyp: "app" }),
    viewer = signed(reader, { scp: "access_as_user" });
  const read = async (token: string, replica = 0) => {
    const res = await call(token, "/api/rule-base", replica);
    expect(res.status).toBe(200);
    return (await res.json()) as RuleWorkspace;
  };
  const initial = await read(script);
  expect(initial.ruleNumbers).toEqual({ "local-a": 1, "local-b": 4 });
  expect(initial.changeSet).toBeNull();
  const removalUrl = "/api/zones/" + home.id + "/removal";
  const proposal = await call(script, removalUrl);
  expect(proposal.status).toBe(200);
  expect(await proposal.json()).toMatchObject({ token: initial.token });
  expect((await call(viewer, removalUrl)).status).toBe(403);
  expect(
    await db
      .selectFrom("user_preferences")
      .select("object_id")
      .where("object_id", "=", service)
      .execute(),
  ).toHaveLength(0);
  const edit = await call(script, "/api/rules/script-private", 1, "PUT", {
    token: initial.token,
    verb: "create",
    rule: {
      id: "script-private",
      name: "Private overlap",
      source: [home.id],
      destination: [remote.id],
      service: ["https"],
      action: "allow",
      enabled: true,
      comment: "",
      ticketReference: "",
      owner: { kind: "group", id: "assigned" },
    },
  });
  expect(edit.status, await edit.text()).toBe(200);
  expect((await read(script)).throughChangeSet).toEqual(["prod-https"]);
  expect((await read(viewer, 1)).ruleNumbers).toEqual(initial.ruleNumbers);
  expect(
    (await call(script, "/api/zones/" + remote.id + "/rules")).status,
  ).toBe(404);
  expect((await call(script, "/api/versions/0/export")).status).toBe(403);
  const published = await call(viewer, "/api/zones/" + home.id + "/rules");
  expect(await published.json()).toMatchObject({
    rules: [
      { id: "local-a", number: 1 },
      { id: "local-b", number: 4 },
    ],
  });
  const { pending } = await db.transaction().execute(async (trx) => {
    await lockAccess(trx, true);
    const pending = Promise.all([
      call(script, "/api/rule-base", 1),
      scopedRead(
        secondary,
        tenantId,
        {
          id: service,
          tenantId,
          kind: "servicePrincipal",
          instanceAdmin: false,
          expiresAt: now + 600,
        },
        "viewer",
        () => Promise.resolve("read"),
      ),
    ]);
    await vi.waitFor(
      async () => {
        const {
          rows: [lock],
        } = await sql<{
          waiting: boolean;
        }>`select count(*) >= 2 as waiting from pg_locks where database=(select oid from pg_database where datname=current_database()) and locktype='advisory' and not granted and classid=1314080582 and objid=66`.execute(
          trx,
        );
        expect(lock?.waiting).toBe(true);
      },
      { timeout: 2500, interval: 20 },
    );
    await sql`delete from scope_assignment where tenant_id=${tenantId} and principal_id=${service}::uuid`.execute(
      trx,
    );
    return { pending };
  });
  const [response, projected] = await pending;
  expect(response.status).toBe(403);
  expect(projected.status).toBe(403);
});

it("creates the first explicit Change set for a script principal without a cookie login", async () => {
  const id = randomUUID(),
    token = signed(id, { idtyp: "app" });
  await grant(id, "servicePrincipal", "editor");
  const listing = await call(token, "/api/change-sets");
  expect(listing.status).toBe(200);
  const before = (await listing.json()) as { token: string };
  expect(
    await db
      .selectFrom("user_preferences")
      .select("object_id")
      .where("object_id", "=", id)
      .execute(),
  ).toEqual([]);
  expect(
    (await call(token, "/api/change-sets", 1, "POST", { token: before.token }))
      .status,
  ).toBe(204);
  const sets = await call(token, "/api/change-sets");
  expect(await sets.json()).toMatchObject({
    sets: [{ ownerId: id, current: true }],
  });
});
