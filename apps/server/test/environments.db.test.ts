import { terraformGitFixture } from "./terraform-git-fixture.js";
import { azureDevOpsFake } from "./azure-devops-fake.js";
import { azureDevOps, ForeignBranch, gitProviders } from "@nsgfw/git";
import { terraformGithubJobs } from "../src/terraform-github.js";
import { checkTerraformContracts } from "../src/terraform-drift.js";
import { checkRecovery } from "@nsgfw/db";
import { recoveryProbe } from "../../../scripts/test-recovery-probe.ts";
import { sql } from "kysely";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  environmentView,
  patternDefaults,
  permissionCheck,
  type EnvironmentInput,
} from "@nsgfw/model/environments";
import {
  managementScope,
  subscriptionScope,
  requiredActions,
  azureRead,
  readNetworkInventory,
  type EnvironmentAccess,
} from "@nsgfw/azure";
import {
  migrate,
  openDatabase,
  replaceSession,
  migrateJobQueue,
  startPermissionWorker,
  startInstanceWorker,
  sharedReadBudget,
} from "@nsgfw/db";
import { buildAppServer } from "../src/http.js";
import { refreshDuePermissions } from "../src/environment-service.js";
import { inventoryJobs } from "../src/network-inventory.js";
import type { ZoneOverview } from "@nsgfw/model/inventory";
import {
  estate,
  fakeCredential,
  inventoryTransport,
} from "../../../packages/azure/test/inventory-fixture.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required.");
const owner = openDatabase(url, "migrate"),
  schema = "test_" + randomUUID().replaceAll("-", "");
const scoped = new URL(url);
scoped.searchParams.set("options", "-c search_path=" + schema);
const db = openDatabase(scoped.href);
const tenantId = randomUUID(),
  origin = "https://console.example.test";
const azure = {
  groupInventory: vi.fn<EnvironmentAccess["groupInventory"]>(),
  verifySubscription: vi.fn<EnvironmentAccess["verifySubscription"]>(),
  permissions: vi.fn<EnvironmentAccess["permissions"]>(),
};
const ctx = { db, tenantId, azure };
const input = (...subscriptionIds: string[]): EnvironmentInput => ({
  name: "Network",
  scope: { kind: "subscriptions", subscriptionIds },
  deploymentMode: "ARM",
  ...patternDefaults,
});
const groupInput = (groupId: string): EnvironmentInput => ({
  ...input(),
  scope: { kind: "managementGroup", groupId },
});
const grant = (
  actions: string[],
  notActions: string[] = [],
  conditional = false,
) => ({
  actions,
  notActions,
  dataActions: [],
  notDataActions: [],
  conditional,
  flowTableCondition: false,
});
const { git, pulls } = terraformGitFixture();
const devops = azureDevOpsFake();
const providers = gitProviders({
  GitHub: git,
  AzureDevOps: azureDevOps({
    credential: devops.credential,
    fetch: devops.fetch,
  }),
});
let app: Awaited<ReturnType<typeof buildAppServer>>;
async function session(admin: boolean, objectId: string = randomUUID()) {
  const token = randomBytes(32).toString("base64url");
  await replaceSession(db, undefined, {
    display_name: "Fixture",
    tenant_id: tenantId,
    object_id: objectId,
    instance_admin: admin,
    auth_time: new Date(),
    session_hash: createHash("sha256").update(token).digest("base64url"),
  });
  return { "__Host-nsgfw-session": token };
}
let admin: Awaited<ReturnType<typeof session>>;
const create = (payload: object, path = "/api/environments") =>
  app.inject({
    url: path,
    method: "POST",
    cookies: admin,
    headers: { origin },
    payload,
  });
const list = async () =>
  environmentView
    .array()
    .parse(
      (await app.inject({ url: "/api/environments", cookies: admin })).json(),
    );
beforeAll(async () => {
  await owner.schema.createSchema(schema).execute();
  await migrate(db);
  await checkRecovery(db, recoveryProbe);
  app = await buildAppServer(undefined, {
    ...ctx,
    git: providers,
    origin,
    accessContact: "admin@example.test",
    identityProvider: { authorizationUrl: vi.fn(), redeem: vi.fn() },
  });
  admin = await session(true);
});
afterAll(async () => {
  await app.close();
  await db.destroy();
  await owner.schema.dropSchema(schema).ifExists().cascade().execute();
  await owner.schema
    .dropSchema(schema + "_queue")
    .ifExists()
    .cascade()
    .execute();
  await owner.destroy();
});
beforeEach(async () => {
  await db.deleteFrom("service_tag_catalog").execute();
  await db.deleteFrom("permission_check").execute();
  await db.deleteFrom("environment_member").execute();
  await db.deleteFrom("environment").execute();
  azure.verifySubscription.mockReset().mockResolvedValue(undefined);
  azure.permissions.mockReset().mockResolvedValue([grant(["*"])]);
  azure.groupInventory.mockReset().mockRejectedValue(new Error("unavailable"));
});

it("dispatches a new Environment through pg-boss, persists its inventory and retains the last complete read after visibility is lost", async () => {
  const sub = randomUUID();
  const saved = await create(input(sub));
  expect(saved.statusCode).toBe(201);
  const env = environmentView.parse(saved.json());
  const fixture = estate(sub);
  const reader = azureRead(
    fakeCredential,
    { run: async (_scope, send) => (await send()).value },
    inventoryTransport(tenantId),
  );
  const read = vi.fn((subs: string[]) =>
    readNetworkInventory(reader, subs, [fixture.own]),
  );
  const jobs = inventoryJobs(db, { tenantId, azure, read });
  expect(await jobs.due()).toContainEqual({ id: env.id, tenant_id: tenantId });
  const url = "/api/environments/" + env.id + "/inventory";
  expect((await app.inject({ url })).statusCode).toBe(401);
  const get = async () =>
    (await app.inject({ url, cookies: admin })).json<{
      status: string;
      observedAt: string;
      snapshot: unknown;
    }>();
  expect(await get()).toMatchObject({ status: "pending", snapshot: null });
  const queueSchema = schema + "_inventory";
  await migrateJobQueue(scoped.href, queueSchema);
  const stop = await startInstanceWorker(
    scoped.href,
    { permissions: () => Promise.resolve(), inventory: jobs },
    queueSchema,
  );
  try {
    await vi.waitFor(
      async () => {
        expect(await get()).toMatchObject({ status: "complete" });
      },
      { timeout: 20000, interval: 200 },
    );
    const complete = await get();
    expect(read).toHaveBeenCalledExactlyOnceWith([sub]);
    expect(complete.snapshot).toMatchObject({
      privateEndpointSubnetIds: [fixture.workload.toLowerCase()],
    });
    const timing = await db
      .selectFrom("network_observation")
      .select(["next_read_at", "attempted_at"])
      .where("environment_id", "=", env.id)
      .executeTakeFirstOrThrow();
    expect(
      Math.abs(
        timing.next_read_at.getTime() -
          timing.attempted_at.getTime() -
          86400000,
      ),
    ).toBeLessThan(3000);
    expect(await jobs.due()).toEqual([]);
    await db
      .updateTable("network_observation")
      .set({ next_read_at: new Date(0) })
      .where("environment_id", "=", env.id)
      .execute();
    expect(await jobs.due()).toContainEqual({
      id: env.id,
      tenant_id: tenantId,
    });
    azure.permissions.mockRejectedValue(new Error("Scope visibility lost"));
    await jobs.observe(tenantId, env.id);
    expect(await get()).toMatchObject({
      status: "incomplete",
      observedAt: complete.observedAt,
      snapshot: complete.snapshot,
    });
    expect(read).toHaveBeenCalledTimes(1);
    const zoneId = randomUUID();
    await db
      .insertInto("rule_base_value")
      .values({
        kind: "zone",
        id: zoneId,
        first_version: 0,
        end_version: null,
        value: JSON.stringify({
          id: zoneId,
          name: "Application Zone",
          subnetId: fixture.vnet + "/subnets/apps",
          environmentId: env.id,
          vnetId: fixture.vnet,
          managedNsgId: randomUUID(),
          prefixes: ["10.42.11.0/24"],
          settings: {
            egressPosture: "strict",
            extraPrefixes: [],
            inheritedDefaults: {
              inboundFromVirtualNetwork: false,
              outboundToVirtualNetwork: false,
              outboundToInternet: false,
            },
          },
        }),
      })
      .execute();
    const overview = await app.inject({ url: "/api/zones", cookies: admin });
    const subnets = overview.json<ZoneOverview[]>()[0]?.subnets;
    expect(
      subnets?.find((s) => s.name === "GatewaySubnet")?.classification,
    ).toBe("notOnboardable");
    expect(subnets?.find((s) => s.name === "workload")?.classification).toBe(
      "notZone",
    );
    expect(subnets?.find((s) => s.name === "apps")).toMatchObject({
      classification: "zone",
      zoneName: "Application Zone",
    });
    const principalId = randomUUID();
    const scopedUser = await session(false, principalId);
    const assign = (role: "viewer" | "editor") =>
      app.inject({
        method: "PUT",
        url: "/api/access/assignments",
        cookies: admin,
        headers: { origin },
        payload: {
          scope: "environment:" + env.id,
          kind: "user",
          principalId,
          role,
        },
      });
    expect((await assign("viewer")).statusCode).toBe(204);
    const zones = () => app.inject({ url: "/api/zones", cookies: scopedUser });
    const raw = () => app.inject({ url, cookies: scopedUser });
    const proposal =
      "/api/zones/onboarding?" +
      new URLSearchParams({
        environmentId: env.id,
        subnetId: fixture.vnet + "/subnets/workload",
      }).toString();
    expect((await raw()).statusCode).toBe(403);
    for (const method of ["GET", "HEAD"] as const)
      expect(
        (await app.inject({ url: proposal, method, cookies: scopedUser }))
          .statusCode,
      ).toBe(403);
    const viewerZones = await zones();
    expect(viewerZones.statusCode).toBe(200);
    expect(
      viewerZones.json<ZoneOverview[]>()[0]?.subnets.map((s) => s.name),
    ).toEqual(["apps"]);
    expect((await assign("editor")).statusCode).toBe(204);
    expect((await raw()).statusCode).toBe(200);
    const adminProposal = await app.inject({ url: proposal, cookies: admin });
    expect([200, 409, 422]).toContain(adminProposal.statusCode);
    expect(
      (await app.inject({ url: proposal, cookies: scopedUser })).statusCode,
    ).toBe(adminProposal.statusCode);
    expect((await zones()).json<ZoneOverview[]>()[0]?.subnets).toEqual(subnets);
  } finally {
    await stop();
    await owner.schema.dropSchema(queueSchema).ifExists().cascade().execute();
  }
}, 30000);

it("shares the ARG read quota and Retry-After cooldown across independent database connections", async () => {
  const other = openDatabase(scoped.href);
  try {
    const starts: number[] = [];
    const report = () => {
      starts.push(performance.now());
      return Promise.resolve({ value: 1, cooldownMs: 650 });
    };
    await Promise.all([
      sharedReadBudget(db).run("graph", report),
      sharedReadBudget(other).run("graph", report),
    ]);
    expect((starts[1] ?? 0) - (starts[0] ?? 0)).toBeGreaterThanOrEqual(640);
  } finally {
    await other.destroy();
  }
});

it("rechecks the administrator before saving an Environment after Azure I/O", async () => {
  const delegated = await session(false),
    token = delegated["__Host-nsgfw-session"];
  const { object_id: principalId } = await db
    .selectFrom("auth_session")
    .select("object_id")
    .where(
      "session_hash",
      "=",
      createHash("sha256").update(token).digest("base64url"),
    )
    .executeTakeFirstOrThrow();
  const assignment = { kind: "user", scope: "instance", principalId };
  expect(
    (
      await app.inject({
        method: "PUT",
        url: "/api/access/assignments",
        headers: { origin },
        cookies: admin,
        payload: { ...assignment, role: "admin" },
      })
    ).statusCode,
  ).toBe(204);
  azure.verifySubscription.mockImplementationOnce(async () => {
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: "/api/access/assignments",
          headers: { origin },
          cookies: admin,
          payload: assignment,
        })
      ).statusCode,
    ).toBe(204);
  });
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/environments",
        headers: { origin },
        cookies: delegated,
        payload: input(randomUUID()),
      })
    ).statusCode,
  ).toBe(403);
  expect(await list()).toEqual([]);
});

it("requires the Instance admin Session and same Origin before any Azure read", async () => {
  const payload = input(randomUUID()),
    guest = await session(false);
  for (const path of ["/api/environments", "/api/environments/check"]) {
    for (const [cookies, expected] of [
      [{}, 401],
      [guest, 403],
    ] as const)
      expect(
        (
          await app.inject({
            method: "POST",
            url: path,
            headers: { origin },
            cookies,
            payload,
          })
        ).statusCode,
      ).toBe(expected);
    for (const headers of [{}, { origin: "https://elsewhere.example.test" }])
      expect(
        (
          await app.inject({
            method: "POST",
            url: path,
            headers,
            cookies: admin,
            payload,
          })
        ).statusCode,
      ).toBe(403);
  }
  expect(
    (await app.inject({ url: "/api/environments", cookies: guest })).statusCode,
  ).toBe(403);
  expect(azure.permissions).not.toHaveBeenCalled();
  expect(azure.verifySubscription).not.toHaveBeenCalled();
});

it("validates both patterns, exclusive scope and immutable ARM mode at the API", async () => {
  const id = randomUUID(),
    valid = input(id);
  for (const changes of [
    { deploymentMode: "Terraform" },
    {
      scope: { kind: "subscriptions", subscriptionIds: [id, id.toUpperCase()] },
    },
    { scope: { kind: "subscriptions", subscriptionIds: [] } },
    { scope: { ...valid.scope, groupId: "other" } },
    { scope: { kind: "managementGroup", groupId: "../other" } },
    { nsgPattern: "{zone}" },
    { nsgPattern: "{subscriptionName}" },
    { nsgPattern: "-bad" },
    { nsgPattern: "a".repeat(81) },
    { resourceGroupPattern: "{subnet}" },
    { resourceGroupPattern: "bad." },
    { resourceGroupPattern: "bad/{{region}}" },
  ])
    expect((await create({ ...valid, ...changes })).statusCode).toBe(400);
  const payload = {
    ...valid,
    nsgPattern: "nsg-{vnet}.{subnet}-{vnetResourceGroup}_{region}",
    resourceGroupPattern:
      "Netz(ö)-{subscriptionName}.{region}_{vnetResourceGroup}",
  };
  expect((await create(payload, "/api/environments/check")).statusCode).toBe(
    200,
  );
  expect(await list()).toEqual([]);
  const result = await create(payload);
  expect(result.statusCode).toBe(201);
  const saved = environmentView.parse(result.json());
  expect(
    (
      await app.inject({
        url: "/api/environments/" + saved.id,
        method: "PATCH",
        cookies: admin,
        headers: { origin },
        payload: { deploymentMode: "Terraform" },
      })
    ).statusCode,
  ).toBe(404);
  expect((await list())[0]).toMatchObject({
    ...payload,
    deploymentMode: "ARM",
  });
  expect(saved.flushConnection).toBe(false);
  const update = (cookies: typeof admin, requestOrigin = origin) =>
    app.inject({
      url: "/api/environments/" + saved.id + "/flush-connection",
      method: "PUT",
      cookies,
      headers: { origin: requestOrigin },
      payload: { flushConnection: true },
    });
  expect((await update(await session(false))).statusCode).toBe(403);
  const principalId = randomUUID();
  const delegated = await session(false, principalId);
  const assign = (scope: string, method: "PUT" | "DELETE") =>
    app.inject({
      method,
      url: "/api/access/assignments",
      headers: { origin },
      cookies: admin,
      payload: {
        scope,
        kind: "user",
        principalId,
        ...(method === "PUT" && { role: "admin" }),
      },
    });
  expect((await update(delegated)).statusCode).toBe(403);
  expect((await assign("environment:" + saved.id, "PUT")).statusCode).toBe(204);
  expect((await assign("instance", "PUT")).statusCode).toBe(204);
  expect((await update(admin, "https://other.example.test")).statusCode).toBe(
    403,
  );
  const output = vi.spyOn(process.stdout, "write");
  try {
    expect((await update(delegated)).statusCode).toBe(204);
    expect((await update(admin)).statusCode).toBe(204);
    const entries = (
      await app.inject({
        url: "/api/audit-log?kind=settings&scope=environment:" + saved.id,
        cookies: admin,
      })
    )
      .json<{ entries: { action: string }[] }>()
      .entries.filter((e) => e.action === "setFlushConnection");
    expect(entries).toMatchObject([
      {
        actor: "Fixture",
        reason: "Enable flushConnection",
        result: "success",
        scopes: ["environment:" + saved.id],
      },
    ]);
    const lines = output.mock.calls
      .map((c) => String(c[0]))
      .join("")
      .split("\n")
      .filter((line) => line.startsWith('{"id"'))
      .map((line) => JSON.parse(line) as unknown);
    expect(lines).toEqual(entries);
  } finally {
    output.mockRestore();
  }
  expect((await assign("instance", "DELETE")).statusCode).toBe(204);
  expect((await update(delegated)).statusCode).toBe(204);
  expect((await assign("environment:" + saved.id, "DELETE")).statusCode).toBe(
    204,
  );
  expect((await update(delegated)).statusCode).toBe(403);
  expect((await list())[0]).toMatchObject({ flushConnection: true });
  expect(azure.groupInventory).not.toHaveBeenCalled();
});

it("returns every missing action per scope, keeps unknowns distinct and requires Reader", async () => {
  const a = randomUUID(),
    b = randomUUID(),
    c = randomUUID();
  azure.permissions.mockImplementation((scope) => {
    if (scope === subscriptionScope(a)) return Promise.resolve([]);
    if (scope === subscriptionScope(b))
      return Promise.resolve([
        grant(["*"], ["Microsoft.Network/*/write"]),
        grant(["Microsoft.Network/networkSecurityGroups/write"]),
      ]);
    return Promise.reject(new Error("sensitive provider detail"));
  });
  const result = await create(input(a, b, c));
  expect(result.statusCode).toBe(422);
  expect(result.body).not.toContain("sensitive");
  const report = permissionCheck.parse(result.json<{ check: unknown }>().check);
  expect(report.roles).toEqual([
    {
      role: "Reader",
      scope: subscriptionScope(a),
      missing: [...requiredActions.Reader],
      unverified: [],
    },
    {
      role: "Writer",
      scope: subscriptionScope(a),
      missing: [...requiredActions.Writer],
      unverified: [],
    },
    {
      role: "ASG Writer",
      scope: subscriptionScope(a),
      missing: [...requiredActions["ASG Writer"]],
      unverified: [],
    },
    {
      role: "Reader",
      scope: subscriptionScope(b),
      missing: [],
      unverified: [],
    },
    {
      role: "Writer",
      scope: subscriptionScope(b),
      missing: ["Microsoft.Network/virtualNetworks/subnets/write"],
      unverified: [],
    },
    {
      role: "ASG Writer",
      scope: subscriptionScope(b),
      missing: requiredActions["ASG Writer"].filter((a) =>
        a.endsWith("/write"),
      ),
      unverified: [],
    },
    {
      role: "Reader",
      scope: subscriptionScope(c),
      missing: [],
      unverified: [...requiredActions.Reader],
    },
    {
      role: "Writer",
      scope: subscriptionScope(c),
      missing: [],
      unverified: [...requiredActions.Writer],
    },
    {
      role: "ASG Writer",
      scope: subscriptionScope(c),
      missing: [],
      unverified: [...requiredActions["ASG Writer"]],
    },
  ]);
  expect(await list()).toEqual([]);
  const warning = await create(input(b));
  expect(warning.statusCode).toBe(201);
  expect(environmentView.parse(warning.json()).check.roles[1]?.missing).toEqual(
    ["Microsoft.Network/virtualNetworks/subnets/write"],
  );
});

it("rejects nested groups, moved memberships and incomplete membership; admits a concurrent claim once", async () => {
  const a = randomUUID(),
    b = randomUUID();
  azure.groupInventory.mockImplementation((id) =>
    Promise.resolve({
      groups: id === "outer" ? ["outer", "inner"] : [id],
      subscriptions: id === "outer" ? [a] : [],
    }),
  );
  expect((await create(groupInput("outer"))).statusCode).toBe(201);
  expect((await create(groupInput("inner"))).statusCode).toBe(409);
  expect((await create(input(a.toUpperCase()))).statusCode).toBe(409);
  azure.groupInventory.mockResolvedValue({
    groups: ["outer"],
    subscriptions: [a, b],
  });
  expect((await create(input(b))).statusCode).toBe(409);
  azure.groupInventory.mockRejectedValue(new Error("inventory incomplete"));
  expect((await create(groupInput("unknown"))).statusCode).toBe(422);
  expect((await create(input(b))).statusCode).toBe(503);
  azure.groupInventory.mockResolvedValue({
    groups: ["outer"],
    subscriptions: [a],
  });
  const writes = await Promise.all([
    create(input(b)),
    create(input(b.toUpperCase())),
  ]);
  expect(writes.map((r) => r.statusCode).sort()).toEqual([201, 409]);
  expect((await list()).length).toBe(2);
});

it("checks group Reader at the root and permits Writer granted at a member subscription", async () => {
  const a = randomUUID(),
    b = randomUUID();
  azure.groupInventory.mockResolvedValue({
    groups: ["root"],
    subscriptions: [a, b],
  });
  azure.permissions.mockImplementation((scope) =>
    Promise.resolve(
      scope === subscriptionScope(a)
        ? [grant(["*"])]
        : [grant([...requiredActions.Reader])],
    ),
  );
  const saved = environmentView.parse(
    (await create(groupInput("root"))).json(),
  );
  expect(
    saved.check.roles.find((r) => r.scope === managementScope("root"))?.role,
  ).toBe("Reader");
  expect(
    saved.check.roles
      .filter((r) => r.role === "Writer")
      .map((r) => [r.scope, r.missing]),
  ).toEqual([
    [subscriptionScope(a), []],
    [subscriptionScope(b), [...requiredActions.Writer]],
  ]);
});

it("keeps verified static scopes healthy and freezes membership changes during a partial daily observation", async () => {
  const unavailable = randomUUID(),
    healthy = randomUUID(),
    previousMember = randomUUID(),
    newMember = randomUUID();
  const fleet = (id: string) => ({ groups: ["fleet"], subscriptions: [id] });
  azure.groupInventory.mockResolvedValue(fleet(previousMember));
  for (const scope of [input(unavailable), input(healthy), groupInput("fleet")])
    expect((await create(scope)).statusCode).toBe(201);
  azure.groupInventory.mockResolvedValue(fleet(newMember));
  azure.verifySubscription.mockImplementation((id) =>
    id === unavailable
      ? Promise.reject(new Error("unavailable"))
      : Promise.resolve(),
  );
  await db
    .updateTable("environment")
    .set({ next_check_at: new Date(0) })
    .execute();
  await refreshDuePermissions(ctx);
  const environments = await list();
  const verified = environments.find((e) =>
    e.subscriptionIds.includes(healthy),
  );
  expect(verified?.check.inventory).toBe("verified");
  expect(verified?.check.roles.map((r) => r.role).sort()).toEqual([
    "ASG Writer",
    "Reader",
    "Writer",
  ]);
  expect(
    verified?.check.roles.every(
      (role) => !role.missing.length && !role.unverified.length,
    ),
  ).toBe(true);
  expect(
    environments.find((e) => e.subscriptionIds.includes(unavailable))?.check
      .inventory,
  ).toBe("unreadable");
  const held = environments.find((e) => e.scope.kind === "managementGroup");
  expect(held?.subscriptionIds).toEqual([previousMember]);
  expect(held?.check.inventory).toBe("unreadable");
});

it("retries a failed daily check with a growing delay and leaves the revision of unchanged Environments alone", async () => {
  const failing = randomUUID(),
    steady = randomUUID();
  const ids: string[] = [];
  for (const id of [failing, steady]) {
    const saved = await create(input(id));
    expect(saved.statusCode, saved.body).toBe(201);
    ids.push(environmentView.parse(saved.json()).id);
  }
  const state = async (id: string | undefined) =>
    (
      await sql<{
        inventory: string;
        revision: number;
        minutes: number;
      }>`select inventory,revision,round(extract(epoch from next_check_at-now())/60)::int minutes
        from environment where id=${id}`.execute(db)
    ).rows[0];
  // Let the delay the last check chose pass.
  const elapse = () =>
    sql`update environment set checked_at=checked_at-(next_check_at-now()),next_check_at=now() where id=${ids[0]}`.execute(
      db,
    );
  await elapse();
  azure.verifySubscription.mockImplementation((id) =>
    id === failing
      ? Promise.reject(new Error("Azure read failed."))
      : Promise.resolve(),
  );
  await refreshDuePermissions(ctx);
  expect(await state(ids[0])).toEqual({
    inventory: "unreadable",
    revision: 2,
    minutes: 5,
  });
  const delays: (number | undefined)[] = [];
  for (let attempt = 0; attempt < 9; attempt++) {
    await elapse();
    await refreshDuePermissions(ctx);
    delays.push((await state(ids[0]))?.minutes);
  }
  expect(delays).toEqual([10, 20, 40, 80, 160, 320, 640, 1280, 1440]);
  // An unchanged result keeps Drift and inventory reads in flight valid.
  expect(await state(ids[0])).toMatchObject({ revision: 2 });
  expect(await state(ids[1])).toEqual({
    inventory: "verified",
    revision: 1,
    minutes: 1440,
  });
  // A permission read that fails for one tick is retried as soon.
  azure.verifySubscription.mockReset().mockResolvedValue(undefined);
  azure.permissions.mockRejectedValueOnce(new Error("Azure read failed."));
  await elapse();
  await refreshDuePermissions(ctx);
  const [first, second] = await Promise.all(ids.map(state));
  expect([first?.minutes, second?.minutes].sort()).toEqual([1440, 5]);
  await sql`update environment set next_check_at=now()`.execute(db);
  await refreshDuePermissions(ctx);
  for (const id of ids)
    expect(await state(id)).toMatchObject({
      inventory: "verified",
      minutes: 1440,
    });
});

it("rejects a check that another worker's unchanged result overtook", async () => {
  expect((await create(input(randomUUID()))).statusCode).toBe(201);
  const due = () =>
    db
      .updateTable("environment")
      .set({ next_check_at: new Date(0) })
      .execute();
  await due();
  azure.verifySubscription.mockImplementationOnce(async () => {
    await refreshDuePermissions(ctx);
    throw new Error("Azure read failed.");
  });
  await expect(refreshDuePermissions(ctx)).rejects.toThrow("catalog changed");
  expect((await list())[0]?.check.inventory).toBe("verified");
});

it("refreshes through two pg-boss workers, preserves claims on failure, and catches up once after restart", async () => {
  const first = randomUUID(),
    second = randomUUID();
  azure.groupInventory.mockResolvedValue({
    groups: ["fleet"],
    subscriptions: [first],
  });
  expect((await create(groupInput("fleet"))).statusCode).toBe(201);
  expect((await create(input(second))).statusCode).toBe(201);
  const queueSchema = schema + "_queue";
  const run = () =>
    startPermissionWorker(
      scoped.href,
      () => refreshDuePermissions(ctx),
      queueSchema,
    );
  await expect(run()).rejects.toThrow(); // A serving role does not install its queue.
  await migrateJobQueue(scoped.href, queueSchema);
  await migrateJobQueue(scoped.href, queueSchema);
  const due = () =>
    db
      .updateTable("environment")
      .set({ next_check_at: new Date(0) })
      .execute();
  await due();
  azure.groupInventory.mockRejectedValue(new Error("cannot read inventory"));
  const [stopA, stopB] = await Promise.all([run(), run()]);
  try {
    await vi.waitFor(
      async () => {
        const rows = await list();
        expect(
          rows.find((e) => e.scope.kind === "managementGroup")?.check.inventory,
        ).toBe("unreadable");
        expect(
          rows.find((e) => e.scope.kind === "subscriptions")?.check.inventory,
        ).toBe("verified");
      },
      { timeout: 15000, interval: 200 },
    );
    expect(
      (await list()).find((e) => e.scope.kind === "managementGroup")
        ?.subscriptionIds,
    ).toEqual([first]);
    expect(
      (await list())
        .find((e) => e.scope.kind === "managementGroup")
        ?.check.roles.find(
          (r) => r.scope === subscriptionScope(first) && r.role === "Reader",
        )?.unverified,
    ).toEqual(requiredActions.Reader);
    // Only the Environment whose result changed gets a new revision.
    expect(
      (
        await db
          .selectFrom("environment")
          .select("revision")
          .orderBy("revision")
          .execute()
      ).map((r) => r.revision),
    ).toEqual([1, 2]);
  } finally {
    await Promise.all([stopA(), stopB()]);
  }
  azure.groupInventory.mockResolvedValue({
    groups: ["fleet"],
    subscriptions: [first, second],
  });
  azure.permissions.mockResolvedValue([grant([...requiredActions.Reader])]);
  await due();
  const stop = await run();
  try {
    await vi.waitFor(
      async () => {
        expect(
          (await list()).every((e) => e.check.inventory === "overlap"),
        ).toBe(true);
      },
      { timeout: 15000, interval: 200 },
    );
    for (const e of await list())
      expect(e.check.roles.find((r) => r.role === "Writer")?.missing).toEqual(
        requiredActions.Writer,
      );
    const saved = await list();
    await refreshDuePermissions(ctx);
    expect(await list()).toEqual(saved);
  } finally {
    await stop();
  }
  const moved = randomUUID();
  azure.groupInventory.mockResolvedValue({
    groups: ["fleet"],
    subscriptions: [moved],
  });
  await due();
  await refreshDuePermissions(ctx);
  const recovered = await list();
  expect(recovered.every((e) => e.check.inventory === "verified")).toBe(true);
  expect(
    recovered.find((e) => e.scope.kind === "managementGroup")?.subscriptionIds,
  ).toEqual([moved]);
  await due();
  azure.permissions.mockClear();
  await refreshDuePermissions({ db });
  expect(azure.permissions).not.toHaveBeenCalled();
  expect((await list()).every((e) => e.check.inventory === "unreadable")).toBe(
    true,
  );
}, 45000);

it("loads the regional tag catalog from onboarded subscriptions on worker startup", async () => {
  const subscription = randomUUID();
  expect((await create(input(subscription))).statusCode).toBe(201);
  const regions = vi.fn(() => Promise.resolve(["eastus"]));
  const tags = vi.fn(() =>
    Promise.resolve([{ name: "Storage.EastUS", prefixes: ["192.0.2.0/24"] }]),
  );
  const { refreshEnvironmentServiceTags } =
    await import("../src/environment-service.js");
  const queueSchema = schema + "_queue";
  await migrateJobQueue(scoped.href, queueSchema);
  const start = () =>
    startInstanceWorker(
      scoped.href,
      {
        permissions: () => Promise.resolve(),
        serviceTags: () =>
          refreshEnvironmentServiceTags(db, tenantId, { regions, tags }),
      },
      queueSchema,
    );
  for (let startup = 0; startup < 2; startup++) {
    const stop = await start();
    try {
      await vi.waitFor(
        async () => {
          expect(regions).toHaveBeenCalledTimes(startup + 1);
          expect(
            await db
              .selectFrom("service_tag_catalog")
              .select("names")
              .execute(),
          ).toEqual([{ names: ["Storage.EastUS"] }]);
        },
        { timeout: 15000, interval: 150 },
      );
    } finally {
      await stop();
    }
  }
  expect(regions).toHaveBeenCalledWith(subscription);
  expect(tags).toHaveBeenCalledTimes(1);
  expect(tags).toHaveBeenCalledWith(subscription, "eastus");
}, 35000);

it("retires absent regional tags only after membership and subscription-wide VNet visibility are verified", async () => {
  const subscription = randomUUID();
  expect((await create(input(subscription))).statusCode).toBe(201);
  const regions = vi.fn().mockResolvedValue(["westus", "eastus"]);
  const tags = (sub: string, region: string) =>
    Promise.resolve([
      { name: "Storage." + region, prefixes: ["192.0.2.0/24"] },
    ]);
  const { refreshEnvironmentServiceTags } =
    await import("../src/environment-service.js");
  const refresh = () =>
    refreshEnvironmentServiceTags(db, tenantId, { regions, tags });
  const names = async () =>
    (
      await db
        .selectFrom("service_tag_catalog")
        .select("region")
        .orderBy("region")
        .execute()
    ).map((r) => r.region);
  const recheck = async () => {
    await db
      .updateTable("environment")
      .set({ next_check_at: new Date(0) })
      .execute();
    await refreshDuePermissions(ctx);
  };
  await refresh();
  expect(await names()).toEqual(["eastus", "westus"]);
  regions.mockResolvedValue(["eastus", "northcentralus"]);
  azure.verifySubscription.mockRejectedValue(new Error("incomplete"));
  await recheck();
  await refresh();
  expect(await names()).toEqual(["eastus", "northcentralus", "westus"]);
  azure.verifySubscription.mockResolvedValue(undefined);
  azure.permissions.mockResolvedValue([
    grant(["*"], ["Microsoft.Network/virtualNetworks/read"]),
  ]);
  await recheck();
  await refresh();
  expect(await names()).toContain("westus");
  azure.permissions.mockResolvedValue([grant(["*"])]);
  await recheck();
  await db
    .updateTable("environment")
    .set({ checked_at: new Date(0) })
    .execute();
  await refresh();
  expect(await names()).toContain("westus");
  await recheck();
  await refresh();
  expect(await names()).toEqual(["eastus", "northcentralus"]);
});

it("derives Setup from persisted state and restricts Environment settings, Audit and Health to effective Roles", async () => {
  const setup = async () =>
    (await app.inject({ url: "/api/admin/setup", cookies: admin })).json<
      Record<string, boolean>
    >();
  expect(await setup()).toMatchObject({
    bootstrap: true,
    environment: false,
    permissions: false,
    zones: false,
    overwrite: false,
    hidden: false,
  });
  const a = (await create(input(randomUUID()))).json<{ id: string }>();
  const b = (await create(input(randomUUID()))).json<{ id: string }>();
  expect(await setup()).toMatchObject({
    environment: true,
    permissions: true,
    zones: false,
  });
  const principalId = randomUUID(),
    scopedAdmin = await session(false, principalId);
  const assign = (role: string) =>
    app.inject({
      method: "PUT",
      url: "/api/access/assignments",
      cookies: admin,
      headers: { origin },
      payload: {
        principalId,
        kind: "user",
        role,
        scope: "environment:" + a.id,
      },
    });
  expect((await assign("admin")).statusCode).toBe(204);
  const get = (url: string) => app.inject({ url, cookies: scopedAdmin });
  const patch = (id: string, payload: object, from = origin) =>
    app.inject({
      method: "PATCH",
      url: "/api/environments/" + id + "/settings",
      cookies: scopedAdmin,
      headers: { origin: from },
      payload,
    });
  expect((await get("/api/instance/settings")).statusCode).toBe(403);
  expect((await get("/api/admin/setup")).statusCode).toBe(403);
  expect(
    (await get("/api/environments")).json<{ id: string }[]>().map((e) => e.id),
  ).toEqual([a.id]);
  expect(
    (await patch(a.id, { automaticOverwrite: true }, "https://invalid.example"))
      .statusCode,
  ).toBe(403);
  expect((await patch(a.id, { secret: "never-record-this" })).statusCode).toBe(
    400,
  );
  expect((await patch(a.id, { driftPollMinutes: 0 })).statusCode).toBe(400);
  expect((await patch(b.id, { hitsWindowDays: 9 })).statusCode).toBe(403);
  expect(
    (
      await patch(a.id, {
        nsgPattern: "new-{subnet}",
        hitsWindowDays: 9,
        automaticOverwrite: true,
        driftPollMinutes: 8,
      })
    ).statusCode,
  ).toBe(204);
  expect(
    (
      await app.inject({
        method: "PUT",
        url: "/api/environments/" + a.id + "/flush-connection",
        cookies: scopedAdmin,
        headers: { origin },
        payload: { flushConnection: true },
      })
    ).statusCode,
  ).toBe(204);
  expect((await get("/api/environments")).json()).toMatchObject([
    {
      id: a.id,
      nsgPattern: "new-{subnet}",
      flushConnection: true,
      hitsWindowDays: 9,
      driftPollMinutes: 8,
    },
  ]);
  expect(await setup()).toMatchObject({ assignments: true, overwrite: true });
  expect((await assign("viewer")).statusCode).toBe(204);
  expect((await patch(a.id, { automaticOverwrite: false })).statusCode).toBe(
    403,
  );
  expect((await get("/api/environments")).statusCode).toBe(403);
  const history = await get("/api/audit-log?kind=settings");
  expect(history.statusCode).toBe(200);
  expect(
    history.json<{ entries: { action: string; scopes: string[] }[] }>().entries,
  ).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        action: "setEnvironmentSettings",
        scopes: ["environment:" + a.id],
      }),
    ]),
  );
  expect(history.body).not.toContain(b.id);
  expect(history.body).not.toContain("never-record-this");
  expect((await get("/api/health/audit-chain")).statusCode).toBe(403);
  await db
    .updateTable("permission_check")
    .set({ missing: ["read-demo"] })
    .execute();
  expect((await get("/api/health/readiness")).body).toContain(a.id);
  expect((await get("/api/health/readiness")).body).not.toContain(b.id);
  expect(await setup()).toMatchObject({ permissions: false });
});

it("onboards Terraform via REST and publishes one bootstrap on concurrent worker runs", async () => {
  const subscription = randomUUID();
  const config = {
    ...input(subscription),
    deploymentMode: "Terraform",
    terraform: {
      owner: "test",
      name: "terraform",
      baseBranch: "release/network",
      pathPattern: ".",
    },
  };
  const preview = await create(config, "/api/environments/check");
  expect(preview.statusCode).toBe(200);
  expect(preview.json()).toMatchObject({
    repositoryAllowsAutoMerge: false,
    roles: [{ role: "Reader" }],
  });
  expect(git.publish).not.toHaveBeenCalled();
  const response = await create(config);
  expect(response.statusCode).toBe(201);
  const env = environmentView.parse(response.json());
  expect(env.terraform).toMatchObject({
    autoMerge: false,
    applyTimeoutMinutes: 120,
    contractVersion: 1,
  });
  await db.transaction().execute(async (trx) => {
    await sql`select set_config('nsgfw.inventory_worker','037',true),set_config('nsgfw.peer_worker','1',true),set_config('nsgfw.recovery_worker','027',true),set_config('nsgfw.handover_worker','031',true),set_config('nsgfw.arm_write_order','020',true),set_config('nsgfw.arm_regional_worker','022a',true)`.execute(
      trx,
    );
    const oldWorker =
      await sql`insert into arm_environment_lease(environment_id,owner,expires_at)
      values(${env.id},${randomUUID()},now()+interval '1 minute') returning owner`.execute(
        trx,
      );
    expect(oldWorker.rows).toEqual([]);
    await sql`select set_config('nsgfw.terraform_worker','040',true)`.execute(
      trx,
    );
    const previousTerraform =
      await sql`insert into arm_environment_lease(environment_id,owner,expires_at)
      values(${env.id},${randomUUID()},now()+interval '1 minute') returning owner`.execute(
        trx,
      );
    expect(previousTerraform.rows).toEqual([]);
    // A 040c worker would send an Overwrite stage through the Deployment pre-check.
    await sql`select set_config('nsgfw.terraform_worker','040c',true)`.execute(
      trx,
    );
    const bootstrapTerraform =
      await sql`insert into arm_environment_lease(environment_id,owner,expires_at)
      values(${env.id},${randomUUID()},now()+interval '1 minute') returning owner`.execute(
        trx,
      );
    expect(bootstrapTerraform.rows).toEqual([]);
  });
  const jobs = terraformGithubJobs(db, tenantId, git, { get: vi.fn() });
  expect(await jobs.due()).toContainEqual({ id: env.id, tenant_id: tenantId });
  await Promise.all([
    jobs.deploy(tenantId, env.id),
    jobs.deploy(tenantId, env.id),
  ]);
  await jobs.deploy(tenantId, env.id);
  expect(git.publish).toHaveBeenCalledTimes(1);
  expect(git.publish).toHaveBeenCalledWith(
    expect.objectContaining({ baseBranch: "release/network" }),
    {
      branch: git.publish.mock.calls[0]?.[1].branch,
      title: "Bootstrap nsgfw Terraform",
      addOnly: true,
      recoverOnly: false,
      files: new Map([
        ["nsgfw.tf", expect.stringContaining("required_providers")],
        ["nsgfw.contract.json", expect.stringContaining('"nsgs": {}')],
      ]),
    },
  );
  expect(git.publish.mock.calls[0]?.[1].branch).toContain(
    "nsgfw/" + env.id + "/bootstrap/",
  );
  const pull = pulls.get(1);
  if (!pull) throw new Error("Expected bootstrap pull request");
  expect(git.mergeWhenAllowed).not.toHaveBeenCalled();
  expect(await list()).toMatchObject([
    { terraformBootstrap: { number: 1, state: "open" } },
  ]);
  const edit = (terraform: object) =>
    app.inject({
      url: "/api/environments/" + env.id + "/settings",
      method: "PATCH",
      headers: { origin },
      cookies: admin,
      payload: { terraform },
    });
  expect((await edit({ baseBranch: "new-base" })).statusCode).toBe(409);
  expect(
    (await edit({ autoMerge: true, applyTimeoutMinutes: 90 })).statusCode,
  ).toBe(204);
  expect(await list()).toMatchObject([
    { terraform: { autoMerge: true, applyTimeoutMinutes: 90 } },
  ]);
  await jobs.deploy(tenantId, env.id);
  expect(git.mergeWhenAllowed).toHaveBeenCalledWith(
    expect.anything(),
    1,
    "head-1",
  );
  expect((await edit({ autoMerge: false })).statusCode).toBe(204);
  expect(git.cancelAutoMerge).toHaveBeenCalledWith(expect.anything(), 1);
  expect(await list()).toMatchObject([
    { terraform: { autoMerge: false, applyTimeoutMinutes: 90 } },
  ]);
  pull.state = "merged";
  await jobs.deploy(tenantId, env.id);
  expect(await jobs.due()).toEqual([]);
  expect(await list()).toMatchObject([
    { terraformBootstrap: { number: 1, state: "merged" } },
  ]);
  expect(
    (await edit({ baseBranch: "new-base", pathPattern: "landing" })).statusCode,
  ).toBe(204);
  await jobs.deploy(tenantId, env.id);
  expect(git.publish).toHaveBeenCalledTimes(2);
  expect(git.publish.mock.calls[1]?.[1].files.has("landing/nsgfw.tf")).toBe(
    true,
  );
});

it("resumes a durable Terraform bootstrap after a lost receipt and bootstraps newly verified subscriptions separately", async () => {
  const old = randomUUID(),
    next = randomUUID();
  azure.groupInventory.mockResolvedValue({ groups: [], subscriptions: [old] });
  const response = await create({
    ...groupInput("bootstrap-membership"),
    deploymentMode: "Terraform",
    terraform: {
      owner: "test",
      name: "durable",
      baseBranch: "release",
      pathPattern: "roots/{subscriptionId}",
    },
  });
  expect(response.statusCode, response.body).toBe(201);
  const env = environmentView.parse(response.json());
  const fake = terraformGitFixture();
  const publish = fake.git.publish.getMockImplementation();
  if (!publish) throw new Error("Missing Git fixture");
  fake.git.publish.mockImplementationOnce(async (repo, change) => {
    await publish(repo, change);
    throw new Error("lost provider response");
  });
  const jobs = terraformGithubJobs(db, tenantId, fake.git, { get: vi.fn() });
  await expect(jobs.deploy(tenantId, env.id)).rejects.toThrow(
    "lost provider response",
  );
  const persisted = await db
    .selectFrom("environment")
    .select(["terraform_bootstrap_state", "terraform_bootstrap_pr"])
    .where("id", "=", env.id)
    .executeTakeFirstOrThrow();
  expect(persisted.terraform_bootstrap_pr).toBeNull();
  expect(persisted.terraform_bootstrap_state?.intent).toMatchObject({
    repository: { name: "durable", baseBranch: "release" },
    subscriptions: [old],
  });
  const moved = await app.inject({
    url: "/api/environments/" + env.id + "/settings",
    method: "PATCH",
    headers: { origin },
    cookies: admin,
    payload: { terraform: { baseBranch: "other" } },
  });
  expect(moved.statusCode).toBe(409);
  // An empty repository change does not lock the other settings.
  const poll = await app.inject({
    url: "/api/environments/" + env.id + "/settings",
    method: "PATCH",
    headers: { origin },
    cookies: admin,
    payload: { driftPollMinutes: 9, terraform: {} },
  });
  expect(poll.statusCode, poll.body).toBe(204);
  await sql`update arm_environment_lease set expires_at=statement_timestamp() where environment_id=${env.id}`.execute(
    db,
  );
  const restarted = terraformGithubJobs(db, tenantId, fake.git, {
    get: vi.fn(),
  });
  await restarted.deploy(tenantId, env.id);
  expect(fake.pulls.size).toBe(1);
  expect(fake.git.publish.mock.calls[1]?.[1].branch).toBe(
    persisted.terraform_bootstrap_state?.intent?.branch,
  );
  await db
    .updateTable("environment")
    .set({ next_check_at: new Date(0) })
    .where("id", "=", env.id)
    .execute();
  azure.groupInventory.mockResolvedValue({
    groups: [],
    subscriptions: [old, next],
  });
  await refreshDuePermissions(ctx);
  const first = fake.pulls.get(1);
  if (!first) throw new Error("Missing recovered bootstrap");
  first.state = "merged";
  await restarted.deploy(tenantId, env.id);
  await restarted.deploy(tenantId, env.id);
  expect(fake.pulls.size).toBe(2);
  expect(
    [...(fake.git.publish.mock.calls[2]?.[1].files.keys() ?? [])].sort(),
  ).toEqual([
    "roots/" + next + "/nsgfw.contract.json",
    "roots/" + next + "/nsgfw.tf",
  ]);
});

/** A Terraform Environment whose bootstrap pull request is open. */
async function openBootstrap(
  name: string,
  base: (sub: string) => [string, string][] = () => [],
  ...others: string[]
) {
  const sub = randomUUID();
  azure.groupInventory.mockResolvedValue({
    groups: [],
    subscriptions: [sub, ...others],
  });
  const response = await create({
    ...groupInput("bootstrap-" + name),
    deploymentMode: "Terraform",
    terraform: {
      owner: "test",
      name,
      baseBranch: "main",
      pathPattern: "roots/{subscriptionId}",
    },
  });
  expect(response.statusCode, response.body).toBe(201);
  const env = environmentView.parse(response.json());
  const fake = terraformGitFixture();
  fake.revisions.set("main", new Map(base(sub)));
  const jobs = terraformGithubJobs(db, tenantId, fake.git, { get: vi.fn() });
  await jobs.deploy(tenantId, env.id);
  const pull = fake.pulls.get(1);
  const files = fake.revisions.get("merge-1");
  if (!pull || !files) throw new Error("Missing bootstrap pull request");
  return {
    fake,
    jobs,
    env,
    pull,
    files,
    deploy: () => jobs.deploy(tenantId, env.id),
    contract: "roots/" + sub + "/nsgfw.contract.json",
    hcl: "roots/" + sub + "/nsgfw.tf",
    backend: "roots/" + sub + "/backend.tf",
    view: async () => (await list()).find((entry) => entry.id === env.id),
    bootstrapped: async () =>
      (
        await db
          .selectFrom("environment")
          .select("terraform_bootstrapped")
          .where("id", "=", env.id)
          .executeTakeFirstOrThrow()
      ).terraform_bootstrapped,
    move: () =>
      app.inject({
        url: "/api/environments/" + env.id + "/settings",
        method: "PATCH",
        headers: { origin },
        cookies: admin,
        payload: { terraform: { baseBranch: "other" } },
      }),
  };
}

it("completes a Terraform bootstrap whose merged branch also got the operator's backend file", async () => {
  const { jobs, pull, files, fake, deploy, backend, view, bootstrapped } =
    await openBootstrap("extra-commit");
  pull.headSha = "head-with-backend";
  pull.state = "merged";
  fake.revisions.set("merge-1", new Map([...files, [backend, "terraform {}"]]));
  await deploy();
  expect(await bootstrapped()).toBe(true);
  expect((await view())?.terraformBootstrap).toMatchObject({
    number: 1,
    state: "merged",
  });
  expect((await view())?.terraformBootstrap?.rejected).toBeUndefined();
  expect(await jobs.due()).toEqual([]);
});

it("shows a Terraform bootstrap that merged without the nsgfw files and opens a new one that restores them", async () => {
  const {
    pull,
    files,
    fake,
    deploy,
    contract,
    hcl,
    backend,
    view,
    bootstrapped,
  } = await openBootstrap("changed-files");
  // Someone edits the Data contract and deletes the default HCL on the branch.
  const merged = new Map([...files, [backend, "terraform {}"]]);
  merged.set(contract, "{}");
  merged.delete(hcl);
  pull.headSha = "head-with-changes";
  pull.state = "merged";
  fake.revisions.set("merge-1", merged);
  fake.revisions.set("main", merged);
  await deploy();
  expect(await bootstrapped()).toBe(false);
  expect((await view())?.terraformBootstrap).toMatchObject({
    number: 1,
    state: "merged",
    rejected: { number: 1, files: [contract, hcl] },
  });
  await deploy();
  expect(fake.pulls.size).toBe(2);
  // The error stays in sight until a bootstrap completes.
  expect((await view())?.terraformBootstrap).toMatchObject({
    number: 2,
    state: "open",
    rejected: { number: 1, files: [contract, hcl] },
  });
  expect(fake.revisions.get("merge-2")).toEqual(
    new Map([...files, [backend, "terraform {}"]]),
  );
  const second = fake.pulls.get(2);
  if (!second) throw new Error("Missing second bootstrap");
  second.state = "merged";
  await deploy();
  expect(await bootstrapped()).toBe(true);
  expect((await view())?.terraformBootstrap?.rejected).toBeUndefined();
});

it("bootstraps a Terraform Environment whose branch someone changed before nsgfw stored its pull request, and never merges it by itself", async () => {
  const { jobs, pull, files, fake, env, deploy, backend, bootstrapped } =
    await openBootstrap("unrecorded");
  await db
    .updateTable("environment")
    .set({
      terraform_bootstrap_pr: null,
      terraform_settings: JSON.stringify({ ...env.terraform, autoMerge: true }),
    })
    .where("id", "=", env.id)
    .execute();
  pull.headSha = "head-with-backend";
  fake.git.publish.mockImplementationOnce(() =>
    Promise.reject(new ForeignBranch({ ...pull })),
  );
  await deploy();
  await deploy();
  expect(fake.git.mergeWhenAllowed).not.toHaveBeenCalledWith(
    expect.anything(),
    1,
    "head-with-backend",
  );
  pull.state = "merged";
  fake.revisions.set("merge-1", new Map([...files, [backend, "terraform {}"]]));
  await deploy();
  expect(await bootstrapped()).toBe(true);
  expect(await jobs.due()).toEqual([]);
});

it("keeps a replaced HCL file when a new Terraform bootstrap restores the Data contract", async () => {
  const { pull, files, fake, deploy, contract, hcl } =
    await openBootstrap("replaced-hcl");
  const merged = new Map(files);
  merged.set(contract, "{}");
  merged.set(hcl, "# the operator's HCL");
  pull.headSha = "head-with-changes";
  pull.state = "merged";
  fake.revisions.set("merge-1", merged);
  fake.revisions.set("main", merged);
  await deploy();
  await deploy();
  expect(fake.revisions.get("merge-2")).toEqual(
    new Map([
      [hcl, "# the operator's HCL"],
      [contract, String(files.get(contract))],
    ]),
  );
});

/** The Data contract of a root that already manages an NSG. */
const preparedContract =
  JSON.stringify(
    {
      contractVersion: 1,
      revision: "prepared",
      engineVersion: "1.3.0",
      nsgs: { "/subscriptions/a/nsg": { name: "nsg" } },
      subnetAssociations: {},
      asgs: {},
      asgMemberships: {},
      imports: { nsgs: {}, asgs: {}, asgMemberships: {} },
    },
    null,
    2,
  ) + "\n";

it("keeps a prepared Data contract when a Terraform bootstrap merges with an extra commit", async () => {
  const { jobs, pull, files, fake, env, deploy, backend, contract, ...rest } =
    await openBootstrap("prepared", (sub) => [
      ["roots/" + sub + "/nsgfw.contract.json", preparedContract],
    ]);
  expect(files.get(contract)).toBe(preparedContract);
  const merged = new Map([...files, [backend, "terraform {}"]]);
  pull.headSha = "head-with-backend";
  pull.state = "merged";
  fake.revisions.set("merge-1", merged);
  fake.revisions.set("main", merged);
  await deploy();
  expect(await rest.bootstrapped()).toBe(true);
  expect((await rest.view())?.terraformBootstrap?.rejected).toBeUndefined();
  expect(await jobs.due()).toEqual([]);
  expect(fake.pulls.size).toBe(1);
  // The Drift poll names the contract that nsgfw did not write.
  await checkTerraformContracts(db, tenantId, env.id, fake.git);
  expect(
    (
      await sql`select path,revision,edit_resources from terraform_contract_file
        where environment_id=${env.id}`.execute(db)
    ).rows,
  ).toEqual([
    {
      path: contract,
      revision: "bootstrap",
      edit_resources: ["/subscriptions/a/nsg"],
    },
  ]);
});

it.each([
  ["with NSGs", preparedContract],
  ["that does not parse", "<<<<<<< main\n" + preparedContract],
])(
  "never writes an empty Data contract over one %s that someone merged with a Terraform bootstrap",
  async (name, edited) => {
    const { pull, files, fake, deploy, contract, hcl, view, bootstrapped } =
      await openBootstrap("filled-" + name.replaceAll(" ", "-"));
    const merged = new Map([...files, [contract, edited]]);
    merged.delete(hcl);
    pull.headSha = "head-with-changes";
    pull.state = "merged";
    fake.revisions.set("merge-1", merged);
    fake.revisions.set("main", merged);
    await deploy();
    expect((await view())?.terraformBootstrap?.rejected?.files).toEqual([hcl]);
    await deploy();
    expect(fake.revisions.get("merge-2")?.get(contract)).toBe(edited);
    expect(fake.revisions.get("merge-2")?.get(hcl)).toBe(files.get(hcl));
    const second = fake.pulls.get(2);
    if (!second) throw new Error("Missing second bootstrap");
    second.state = "merged";
    await deploy();
    expect(await bootstrapped()).toBe(true);
  },
);

it("keeps a Data contract that got its NSGs after nsgfw planned to restore it", async () => {
  const { pull, files, fake, deploy, contract, bootstrapped } =
    await openBootstrap("filled-later");
  const merged = new Map([...files, [contract, "{}"]]);
  pull.headSha = "head-with-changes";
  pull.state = "merged";
  fake.revisions.set("merge-1", merged);
  fake.revisions.set("main", merged);
  await deploy();
  fake.git.publish.mockImplementationOnce(() => {
    fake.revisions.set(
      "main",
      new Map([...files, [contract, preparedContract]]),
    );
    return Promise.reject(new Error("provider unavailable"));
  });
  await expect(deploy()).rejects.toThrow("provider unavailable");
  await sql`update arm_environment_lease set expires_at=statement_timestamp()`.execute(
    db,
  );
  await deploy();
  expect(fake.pulls.size).toBe(1);
  expect(await bootstrapped()).toBe(true);
});

it("does not add an empty Data contract to a prepared root whose contract someone deleted while another root lacks its files", async () => {
  const other = randomUUID();
  const { pull, files, fake, deploy, contract, hcl, bootstrapped } =
    await openBootstrap(
      "deleted-prepared",
      (sub) => [["roots/" + sub + "/nsgfw.contract.json", preparedContract]],
      other,
    );
  const merged = new Map(files);
  merged.delete(contract);
  merged.delete("roots/" + other + "/nsgfw.tf");
  pull.headSha = "head-with-changes";
  pull.state = "merged";
  fake.revisions.set("merge-1", merged);
  fake.revisions.set("main", merged);
  await deploy();
  await deploy();
  const restored = fake.revisions.get("merge-2");
  expect(restored?.has("roots/" + other + "/nsgfw.tf")).toBe(true);
  expect(restored?.has(hcl)).toBe(true);
  expect(restored?.has(contract)).toBe(false);
  const second = fake.pulls.get(2);
  if (!second) throw new Error("Missing second bootstrap");
  second.state = "merged";
  await deploy();
  expect(await bootstrapped()).toBe(true);
});

it("judges a Data contract by what the base branch held when nsgfw never stored its bootstrap pull request", async () => {
  // Empty, but not in the bytes that nsgfw writes.
  const prepared = '{"contractVersion":1,"nsgs":{}}';
  const { pull, files, fake, env, deploy, backend, contract, ...rest } =
    await openBootstrap("unrecorded-prepared", (sub) => [
      ["roots/" + sub + "/nsgfw.contract.json", prepared],
    ]);
  await db
    .updateTable("environment")
    .set({ terraform_bootstrap_pr: null })
    .where("id", "=", env.id)
    .execute();
  expect(files.get(contract)).toBe(prepared);
  pull.headSha = "head-with-backend";
  pull.state = "merged";
  fake.revisions.set("merge-1", new Map([...files, [backend, "terraform {}"]]));
  fake.git.publish.mockImplementationOnce(() =>
    Promise.reject(new ForeignBranch({ ...pull })),
  );
  await deploy();
  expect((await rest.view())?.terraformBootstrap?.rejected).toBeUndefined();
  expect(await rest.bootstrapped()).toBe(true);
});

it("rejects a second Terraform bootstrap that merged with a changed Data contract", async () => {
  const { pull, files, fake, deploy, contract, hcl, view, bootstrapped } =
    await openBootstrap("second-changed");
  // The first bootstrap merges with its Data contract but without the HCL.
  const merged = new Map(files);
  merged.delete(hcl);
  pull.headSha = "head-without-hcl";
  pull.state = "merged";
  fake.revisions.set("merge-1", merged);
  fake.revisions.set("main", merged);
  await deploy();
  await deploy();
  const second = fake.pulls.get(2);
  if (!second) throw new Error("Missing second bootstrap");
  const changed = new Map([...files, [contract, "{}"]]);
  second.headSha = "head-with-changes";
  second.state = "merged";
  fake.revisions.set("merge-2", changed);
  fake.revisions.set("main", changed);
  await deploy();
  expect(await bootstrapped()).toBe(false);
  expect((await view())?.terraformBootstrap?.rejected).toMatchObject({
    number: 2,
    files: [contract],
  });
  await deploy();
  expect(fake.revisions.get("merge-3")).toEqual(files);
});

it("keeps a prepared Data contract in Azure DevOps when its bootstrap merges with an extra commit and auto-merge is on", async () => {
  const [a, b] = [randomUUID(), randomUUID()].sort() as [string, string];
  const contract = (sub: string) => "roots/" + sub + "/nsgfw.contract.json";
  const hcl = (sub: string) => "roots/" + sub + "/nsgfw.tf";
  const target = azureDevOpsFake({
    repository: "prepared roots",
    files: { [contract(a)]: preparedContract, [hcl(a)]: "# prepared\n" },
  });
  azure.groupInventory.mockResolvedValue({ groups: [], subscriptions: [a, b] });
  const terraform = { pathPattern: "roots/{subscriptionId}", autoMerge: true };
  const saved = await create({
    ...groupInput("bootstrap-prepared-devops"),
    deploymentMode: "Terraform",
    terraform: {
      ...terraform,
      owner: "test",
      name: "prepared-devops",
      baseBranch: "main",
    },
  });
  expect(saved.statusCode, saved.body).toBe(201);
  const env = environmentView.parse(saved.json());
  await sql`update instance_commit_policy set azure_devops_enabled=true`.execute(
    db,
  );
  await db
    .updateTable("environment")
    .set({
      terraform_settings: JSON.stringify({
        ...env.terraform,
        ...target.settings,
      }),
    })
    .where("id", "=", env.id)
    .execute();
  const jobs = terraformGithubJobs(
    db,
    tenantId,
    gitProviders({
      AzureDevOps: azureDevOps({
        credential: target.credential,
        fetch: target.fetch,
      }),
    }),
    { get: vi.fn() },
  );
  const bootstrapped = async () =>
    (
      await db
        .selectFrom("environment")
        .select("terraform_bootstrapped")
        .where("id", "=", env.id)
        .executeTakeFirstOrThrow()
    ).terraform_bootstrapped;
  const branch = (number: number) =>
    String(target.pulls.get(number)?.sourceRefName).slice("refs/heads/".length);
  await jobs.deploy(tenantId, env.id);
  const written = target.file(branch(1), contract(b));
  // One extra commit empties the contract of nsgfw, another adds the backend.
  target.pushAs(branch(1), contract(b), "{}");
  target.pushAs(branch(1), "roots/" + b + "/backend.tf", "terraform {}\n");
  target.complete(1);
  for (let run = 0; run < 6; run++) await jobs.deploy(tenantId, env.id);
  expect(target.file("main", contract(a))).toBe(preparedContract);
  expect(target.file("main", hcl(a))).toBe("# prepared\n");
  expect(target.file("main", contract(b))).toBe(written);
  expect(target.pulls.size).toBe(2);
  expect(await bootstrapped()).toBe(true);
});

it("moves a Terraform Environment to another base branch after its bootstrap merged without the nsgfw files", async () => {
  const { pull, fake, deploy, move, view } = await openBootstrap("moved");
  pull.headSha = "head-with-changes";
  pull.state = "merged";
  fake.revisions.set("merge-1", new Map());
  await deploy();
  const moved = await move();
  expect(moved.statusCode, moved.body).toBe(204);
  expect((await view())?.terraformBootstrap).toBeUndefined();
});

it("retires an unscoped legacy Terraform bootstrap with upstream auto-merge before rebootstrap", async () => {
  const old = randomUUID(),
    next = randomUUID();
  azure.groupInventory.mockResolvedValue({ groups: [], subscriptions: [old] });
  const saved = await create({
    ...groupInput("legacy-bootstrap"),
    deploymentMode: "Terraform",
    terraform: {
      owner: "test",
      name: "legacy",
      baseBranch: "main",
      pathPattern: "roots/{subscriptionId}",
      autoMerge: true,
    },
  });
  expect(saved.statusCode).toBe(201);
  const env = environmentView.parse(saved.json());
  const settings = env.terraform;
  if (!settings) throw new Error("Missing Terraform configuration");
  const fake = terraformGitFixture();
  const legacy = await fake.git.publish(settings, {
    title: "Legacy",
    branch: "bootstrap-040",
    files: new Map([["roots/" + old + "/nsgfw.tf", "legacy"]]),
  });
  if (!legacy) throw new Error("Missing legacy bootstrap");
  await db
    .updateTable("environment")
    .set({
      terraform_bootstrap_pr: JSON.stringify(legacy),
      terraform_bootstrap_state: null,
      inventory: "unreadable",
      next_check_at: new Date(0),
    })
    .where("id", "=", env.id)
    .execute();

  fake.git.close.mockRejectedValueOnce(new Error("restart after cancellation"));
  const job = () =>
    terraformGithubJobs(db, tenantId, fake.git, { get: vi.fn() });
  expect(await job().due()).toContainEqual({ id: env.id, tenant_id: tenantId });
  await expect(job().deploy(tenantId, env.id)).rejects.toThrow(
    "restart after cancellation",
  );
  expect(fake.git.cancelAutoMerge).toHaveBeenCalledWith(
    expect.anything(),
    legacy.number,
  );
  expect(fake.git.mergeWhenAllowed).not.toHaveBeenCalled();
  expect(fake.pulls.size).toBe(1);
  await sql`update arm_environment_lease set expires_at=statement_timestamp() where environment_id=${env.id}`.execute(
    db,
  );
  await job().deploy(tenantId, env.id);
  expect(fake.pulls.get(legacy.number)?.state).toBe("closed");
  expect(fake.git.cancelAutoMerge).toHaveBeenCalledTimes(2);
  expect(fake.pulls.size).toBe(1);
  azure.groupInventory.mockResolvedValue({ groups: [], subscriptions: [next] });
  await refreshDuePermissions(ctx);
  await job().deploy(tenantId, env.id);
  expect(fake.pulls.size).toBe(2);
  expect(
    [...(fake.git.publish.mock.calls[1]?.[1].files.keys() ?? [])].sort(),
  ).toEqual([
    "roots/" + next + "/nsgfw.contract.json",
    "roots/" + next + "/nsgfw.tf",
  ]);
});

it("onboards an Azure DevOps repository through the Tool identity and bootstraps it like GitHub", async () => {
  const subscription = randomUUID();
  const settings = {
    ...devops.settings,
    pathPattern: "roots/{subscriptionId}",
  };
  const config = {
    ...input(subscription),
    deploymentMode: "Terraform",
    terraform: settings,
  };
  const check = (terraform: object) =>
    create({ ...config, terraform }, "/api/environments/check");
  const withoutProject = { ...settings, project: undefined };
  for (const invalid of [
    { ...settings, project: "_hidden" },
    { ...settings, project: "a/b" },
    { ...settings, name: "web" },
    { ...settings, owner: "-contoso" },
    withoutProject,
    {
      owner: "contoso",
      name: "infra",
      baseBranch: "main",
      pathPattern: ".",
      project: "p",
    },
  ])
    expect((await check(invalid)).statusCode).toBe(400);
  const sent = devops.requests.length;
  await sql`update instance_commit_policy set azure_devops_enabled=false`.execute(
    db,
  );
  const disabled = await check(settings);
  expect(disabled.statusCode).toBe(409);
  expect(disabled.json()).toMatchObject({ code: "azureDevOpsDisabled" });
  expect(devops.requests).toHaveLength(sent);
  await sql`update instance_commit_policy set azure_devops_enabled=true`.execute(
    db,
  );
  const checks = git.allowsAutoMerge.mock.calls.length;
  const preview = await check(settings);
  expect(preview.statusCode, preview.body).toBe(200);
  expect(preview.json()).toMatchObject({ repositoryAllowsAutoMerge: true });
  expect(git.allowsAutoMerge).toHaveBeenCalledTimes(checks);
  expect(
    (await check({ ...settings, project: "Elsewhere" })).json(),
  ).toMatchObject({ code: "gitRepositoryAccess" });
  const saved = await create(config);
  expect(saved.statusCode, saved.body).toBe(201);
  const env = environmentView.parse(saved.json());
  expect(env.terraform).toMatchObject({
    provider: "AzureDevOps",
    owner: "contoso",
    project: "Network Platform",
    name: "landing zones",
    autoMerge: false,
  });
  expect(
    (
      await create({
        ...input(randomUUID()),
        deploymentMode: "Terraform",
        terraform: { ...settings, owner: "CONTOSO", name: "Landing Zones" },
      })
    ).json(),
  ).toMatchObject({ code: "terraformRepositoryInUse" });

  // Migration 045: the same organization and name in another project is
  // another repository, and the previous worker cannot lease this one.
  const row = (project: string) => ({
    id: randomUUID(),
    tenant_id: tenantId,
    name: "Index " + project,
    scope: JSON.stringify({ kind: "subscriptions", subscriptionIds: [] }),
    deployment_mode: "Terraform" as const,
    terraform_settings: JSON.stringify({ ...settings, project }),
    nsg_pattern: "nsg",
    resource_group_pattern: "rg",
    inventory: "unreadable" as const,
    checked_at: new Date(),
    next_check_at: new Date(),
  });
  const sibling = row("Shared Services");
  await db.insertInto("environment").values(sibling).execute();
  await expect(
    db.insertInto("environment").values(row("network platform")).execute(),
  ).rejects.toMatchObject({ code: "23505" });
  await db.deleteFrom("environment").where("id", "=", sibling.id).execute();
  const lease = (...configured: [string, string][]) =>
    db.transaction().execute(async (trx) => {
      await sql`select set_config('nsgfw.inventory_worker','037',true),set_config('nsgfw.peer_worker','1',true),set_config('nsgfw.recovery_worker','027',true),set_config('nsgfw.handover_worker','031',true),set_config('nsgfw.arm_write_order','020',true),set_config('nsgfw.arm_regional_worker','022a',true)`.execute(
        trx,
      );
      for (const [name, value] of configured)
        await sql`select set_config(${name},${value},true)`.execute(trx);
      const { rows } =
        await sql`insert into arm_environment_lease(environment_id,owner,expires_at)
        values(${env.id},${randomUUID()},now()+interval '1 minute') returning owner`.execute(
          trx,
        );
      await sql`delete from arm_environment_lease where environment_id=${env.id}`.execute(
        trx,
      );
      return rows.length;
    });
  expect(await lease(["nsgfw.terraform_worker", "054"])).toBe(0);
  expect(
    await lease(
      ["nsgfw.terraform_worker", "049"],
      ["nsgfw.terraform_members", "052"],
    ),
  ).toBe(0);
  // Migration 044 still fences a worker without Overwrite stages.
  expect(
    await lease(
      ["nsgfw.terraform_worker", "040c"],
      ["nsgfw.terraform_providers", "045"],
    ),
  ).toBe(0);
  // Migration 049 fences a worker whose pre-check fails an Adopt on its Drift.
  expect(
    await lease(
      ["nsgfw.terraform_worker", "044"],
      ["nsgfw.terraform_providers", "045"],
    ),
  ).toBe(0);
  // Migration 052 fences a worker without Terraform member steps.
  expect(
    await lease(
      ["nsgfw.terraform_worker", "049"],
      ["nsgfw.terraform_providers", "045"],
    ),
  ).toBe(0);
  expect(
    await lease(
      ["nsgfw.terraform_worker", "044"],
      ["nsgfw.terraform_providers", "045"],
      ["nsgfw.terraform_members", "052"],
    ),
  ).toBe(0);
  // Migration 054 fences a worker that takes a merge from Recovery mode.
  expect(
    await lease(
      ["nsgfw.terraform_worker", "049"],
      ["nsgfw.terraform_providers", "045"],
      ["nsgfw.terraform_members", "052"],
    ),
  ).toBe(0);
  // It keeps the provider fence of 045 and the member step fence of 052.
  expect(
    await lease(
      ["nsgfw.terraform_worker", "054"],
      ["nsgfw.terraform_members", "052"],
    ),
  ).toBe(0);
  expect(
    await lease(
      ["nsgfw.terraform_worker", "054"],
      ["nsgfw.terraform_providers", "045"],
    ),
  ).toBe(0);
  expect(
    await lease(
      ["nsgfw.terraform_worker", "049"],
      ["nsgfw.terraform_providers", "045"],
      ["nsgfw.terraform_members", "052"],
      ["nsgfw.terraform_imports", "055"],
    ),
  ).toBe(0);
  // Migration 055 fences a worker that does not import associations.
  expect(
    await lease(
      ["nsgfw.terraform_worker", "054"],
      ["nsgfw.terraform_providers", "045"],
      ["nsgfw.terraform_members", "052"],
    ),
  ).toBe(0);
  expect(
    await lease(
      ["nsgfw.terraform_worker", "054"],
      ["nsgfw.terraform_providers", "045"],
      ["nsgfw.terraform_imports", "055"],
    ),
  ).toBe(0);
  expect(
    await lease(
      ["nsgfw.terraform_worker", "054"],
      ["nsgfw.terraform_members", "052"],
      ["nsgfw.terraform_imports", "055"],
    ),
  ).toBe(0);
  expect(
    await lease(
      ["nsgfw.terraform_worker", "054"],
      ["nsgfw.terraform_providers", "045"],
      ["nsgfw.terraform_members", "052"],
      ["nsgfw.terraform_imports", "055"],
    ),
  ).toBe(1);

  const githubOnly = terraformGithubJobs(
    db,
    tenantId,
    gitProviders({ GitHub: git }),
    { get: vi.fn() },
  );
  expect(await githubOnly.due()).not.toContainEqual({
    id: env.id,
    tenant_id: tenantId,
  });
  await githubOnly.deploy(tenantId, env.id);
  expect(devops.pulls.size).toBe(0);
  const jobs = terraformGithubJobs(db, tenantId, providers, { get: vi.fn() });
  expect(await jobs.due()).toContainEqual({ id: env.id, tenant_id: tenantId });
  const published = git.publish.mock.calls.length;
  await Promise.all([
    jobs.deploy(tenantId, env.id),
    jobs.deploy(tenantId, env.id),
  ]);
  await jobs.deploy(tenantId, env.id);
  expect(git.publish).toHaveBeenCalledTimes(published);
  expect(devops.pulls.size).toBe(1);
  const pull = devops.pulls.get(1);
  if (!pull) throw new Error("Expected bootstrap pull request");
  const branch = pull.sourceRefName.slice("refs/heads/".length);
  expect(branch).toMatch(
    new RegExp("^nsgfw/" + env.id + "/bootstrap/[a-f0-9]{16}$"),
  );
  expect(pull).toMatchObject({
    title: "Bootstrap nsgfw Terraform",
    status: "active",
  });
  expect(pull.autoCompleteSetBy).toBeUndefined();
  expect(devops.files(branch)).toEqual([
    "README.md",
    "roots/" + subscription + "/nsgfw.contract.json",
    "roots/" + subscription + "/nsgfw.tf",
  ]);
  expect(devops.file(branch, "roots/" + subscription + "/nsgfw.tf")).toContain(
    "required_providers",
  );
  const persisted = await db
    .selectFrom("environment")
    .select("terraform_bootstrap_state")
    .where("id", "=", env.id)
    .executeTakeFirstOrThrow();
  expect(persisted.terraform_bootstrap_state?.intent?.repository).toEqual({
    provider: "AzureDevOps",
    project: "Network Platform",
    owner: "contoso",
    name: "landing zones",
    baseBranch: "main",
  });
  expect(
    (await list()).find((entry) => entry.id === env.id)?.terraformBootstrap,
  ).toEqual({
    number: 1,
    url: "https://dev.azure.com/contoso/Network%20Platform/_git/landing%20zones/pullrequest/1",
    headSha: devops.head(branch),
    state: "open",
  });

  const edit = (terraform: object) =>
    app.inject({
      url: "/api/environments/" + env.id + "/settings",
      method: "PATCH",
      headers: { origin },
      cookies: admin,
      payload: { terraform },
    });
  expect((await edit({ project: "Elsewhere" })).statusCode).toBe(409);
  expect((await edit({ autoMerge: true })).statusCode).toBe(204);
  await jobs.deploy(tenantId, env.id);
  expect(pull.status).toBe("completed");
  expect(devops.files("main")).toContain("roots/" + subscription + "/nsgfw.tf");
  await jobs.deploy(tenantId, env.id);
  expect(await jobs.due()).not.toContainEqual({
    id: env.id,
    tenant_id: tenantId,
  });
  expect((await list()).find((entry) => entry.id === env.id)).toMatchObject({
    terraformBootstrap: { number: 1, state: "merged" },
    repositoryAllowsAutoMerge: true,
  });

  expect(
    (await edit({ provider: "GitHub", owner: "test", name: "moved" }))
      .statusCode,
  ).toBe(204);
  const moved = (await list()).find((entry) => entry.id === env.id);
  expect(moved).toMatchObject({
    terraform: { owner: "test", name: "moved", autoMerge: true },
    repositoryAllowsAutoMerge: false,
  });
  expect(moved?.terraform?.project).toBeUndefined();
  expect(moved?.terraformBootstrap).toBeUndefined();
  // A previous replica parses GitHub settings without a provider.
  const stored = await db
    .selectFrom("environment")
    .select(sql<boolean>`terraform_settings ? 'provider'`.as("provider"))
    .where("id", "=", env.id)
    .executeTakeFirstOrThrow();
  expect(stored.provider).toBe(false);
  await sql`delete from arm_environment_lease where environment_id=${env.id}`.execute(
    db,
  );
  expect(await lease(["nsgfw.terraform_worker", "040c"])).toBe(0);
  expect(await lease(["nsgfw.terraform_worker", "044"])).toBe(0);
  expect(
    await lease(
      ["nsgfw.terraform_worker", "044"],
      ["nsgfw.terraform_members", "052"],
    ),
  ).toBe(0);
  expect(await lease(["nsgfw.terraform_worker", "049"])).toBe(0);
  expect(
    await lease(
      ["nsgfw.terraform_worker", "049"],
      ["nsgfw.terraform_members", "052"],
    ),
  ).toBe(0);
  expect(
    await lease(
      ["nsgfw.terraform_worker", "049"],
      ["nsgfw.terraform_members", "052"],
      ["nsgfw.terraform_imports", "055"],
    ),
  ).toBe(0);
  expect(await lease(["nsgfw.terraform_worker", "054"])).toBe(0);
  expect(
    await lease(
      ["nsgfw.terraform_worker", "054"],
      ["nsgfw.terraform_providers", "045"],
    ),
  ).toBe(0);
  expect(
    await lease(
      ["nsgfw.terraform_worker", "054"],
      ["nsgfw.terraform_members", "052"],
    ),
  ).toBe(0);
  expect(
    await lease(
      ["nsgfw.terraform_worker", "054"],
      ["nsgfw.terraform_imports", "055"],
    ),
  ).toBe(0);
  expect(
    await lease(
      ["nsgfw.terraform_worker", "054"],
      ["nsgfw.terraform_members", "052"],
      ["nsgfw.terraform_imports", "055"],
    ),
  ).toBe(1);
});

it("keeps Azure DevOps onboarding off until the migration owner enables it and leaves existing Azure DevOps Environments editable", async () => {
  await sql`update instance_commit_policy set azure_devops_enabled=false`.execute(
    db,
  );
  const terraform = {
    pathPattern: ".",
    autoMerge: false,
    contractVersion: 1,
    applyTimeoutMinutes: 120,
  };
  const row = (settings: object) => ({
    id: randomUUID(),
    tenant_id: tenantId,
    name: "Rollout",
    scope: JSON.stringify({ kind: "subscriptions", subscriptionIds: [] }),
    deployment_mode: "Terraform" as const,
    terraform_settings: JSON.stringify({ ...terraform, ...settings }),
    nsg_pattern: "nsg",
    resource_group_pattern: "rg",
    inventory: "unreadable" as const,
    checked_at: new Date(),
    next_check_at: new Date(),
  });
  await expect(
    db.insertInto("environment").values(row(devops.settings)).execute(),
  ).rejects.toThrow("Azure DevOps Environments are not enabled");
  const github = row({ owner: "test", name: "rollout", baseBranch: "main" });
  await db.insertInto("environment").values(github).execute();
  await expect(
    db
      .updateTable("environment")
      .set({
        terraform_settings: JSON.stringify({
          ...terraform,
          ...devops.settings,
        }),
      })
      .where("id", "=", github.id)
      .execute(),
  ).rejects.toThrow("Azure DevOps Environments are not enabled");
  const settings = (patch: object) =>
    app.inject({
      url: "/api/environments/" + github.id + "/settings",
      method: "PATCH",
      headers: { origin },
      cookies: admin,
      payload: { terraform: patch },
    });
  expect((await settings(devops.settings)).statusCode).toBe(409);

  await sql`update instance_commit_policy set azure_devops_enabled=true`.execute(
    db,
  );
  expect((await settings(devops.settings)).statusCode).toBe(204);
  // Rolling back the switch must not lock the Environment or its daily check.
  await sql`update instance_commit_policy set azure_devops_enabled=false`.execute(
    db,
  );
  expect((await settings({ autoMerge: true })).statusCode).toBe(204);
  await db
    .insertInto("environment")
    .values({ ...row(devops.settings), id: github.id })
    .onConflict((conflict) =>
      conflict.column("id").doUpdateSet({
        revision: sql<number>`environment.revision + 1`,
      }),
    )
    .execute();
  expect(
    (
      await db
        .selectFrom("environment")
        .select("terraform_settings")
        .where("id", "=", github.id)
        .executeTakeFirstOrThrow()
    ).terraform_settings,
  ).toMatchObject({ provider: "AzureDevOps", autoMerge: true });
});
