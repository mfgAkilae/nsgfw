import { vnetId as onboardingVnetId } from "../../../e2e/onboarding-fixture.js";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkRecovery } from "@nsgfw/db";
import { recoveryProbe } from "../../../scripts/test-recovery-probe.ts";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { sql } from "kysely";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import {
  loadPreview,
  materializePreview,
  openDatabase,
  migrate,
  replaceSession,
  type CommitRequest,
} from "@nsgfw/db";
import {
  ruleBaseSchema,
  zoneSchema,
  anyAddress,
  anyService,
  type Rule,
} from "@nsgfw/model";
import {
  computeDraftPreview,
  createTranslationSnapshot,
  engineVersion,
  previewSummary,
  versionWriteState,
} from "@nsgfw/engine";
import { buildAppServer } from "../src/http.js";
import type { RuleWorkspace } from "../../web/src/rule-api.js";

declare module "vitest" {
  interface TaskMeta {
    from031?: boolean;
    from032?: boolean;
    from034?: boolean;
    from036?: boolean;
    from039a?: boolean;
  }
}
export function previous039aModule(relative: string) {
  const root = process.env.NSGFW_039A_ROOT;
  if (!root) throw Error("Missing built 039a checkout");
  return pathToFileURL(resolve(root, relative)).href;
}
export function previous036Module(relative: string) {
  const root = process.env.NSGFW_036_ROOT;
  if (!root) throw Error("Missing built 036 checkout");
  return pathToFileURL(resolve(root, relative)).href;
}
export function previous034Module(relative: string) {
  const root = process.env.NSGFW_034_ROOT;
  if (!root) throw Error("Missing built 034 checkout");
  return pathToFileURL(resolve(root, relative)).href;
}
export function previous032Module(relative: string) {
  const root = process.env.NSGFW_032_ROOT;
  if (!root) throw Error("Missing built 032 checkout");
  return pathToFileURL(resolve(root, relative)).href;
}

export function previous031Module(relative: string) {
  const root = process.env.NSGFW_031_ROOT;
  if (!root) throw Error("Missing built 031 checkout");
  return pathToFileURL(resolve(root, relative)).href;
}

// Replay a legacy publisher that creates the Version but omits the onboarded Zone.
export async function attemptIncompleteOnboarding(
  draft: Pick<CommitRequest, "setId" | "revision" | "token">,
  version: number,
  reviewKey?: string,
  readsInventoryAdopt = false,
) {
  const toolPathReview = reviewKey ? JSON.stringify({ reviewKey }) : null;
  await db.transaction().execute(async (trx) => {
    if (readsInventoryAdopt)
      await sql`select set_config('nsgfw.inventory_publication',${draft.setId},true)`.execute(
        trx,
      );
    await trx
      .insertInto("rule_base_version")
      .values({ number: version })
      .execute();
    await sql`insert into version_commit
      (number, set_id, revision, edit_token, actor_name, engine_version, description, ticket, tool_path_review)
      values (${version}, ${draft.setId}, ${draft.revision}, ${draft.token},
        'Previous replica', '1.0.0', 'Skipped operation', '', ${toolPathReview}::jsonb)`.execute(
      trx,
    );
    await sql`set constraints version_contains_onboarded_zones immediate`.execute(
      trx,
    );
  });
}

const url = process.env.DATABASE_URL;
if (!url)
  throw new Error("DATABASE_URL required for the Version integration test");
const root = openDatabase(url, "migrate"),
  schema = "versions_" + randomUUID().replaceAll("-", "");
const address = new URL(url);
address.searchParams.set("options", "-c search_path=" + schema);
const db = openDatabase(address.href);
const tenantId = randomUUID(),
  origin = "https://versions.example.test",
  envId = randomUUID();
const options = {
  paths: [
    {
      source: { address: "192.0.2.4" },
      destination: { address: "198.51.100.53" },
      protocol: "udp" as const,
      port: 53,
    },
  ],
  db,
  tenantId,
  origin,
  accessContact: "contact-one",
  checkPlannedPolicies: () => Promise.resolve({ blocked: false, findings: [] }),
  commitPrecheck: () => Promise.resolve(null),
  identityProvider: {
    credential: "fixture-only-identity-credential",
    authorizationUrl() {
      throw new Error("Unused");
    },
    redeem() {
      throw new Error("Unused");
    },
  },
};
const subscriptionId = randomUUID(),
  vnetId =
    "/subscriptions/" +
    subscriptionId +
    "/resourcegroups/test/providers/microsoft.network/virtualnetworks/estate";
const zone = zoneSchema.parse({
  id: "edge",
  name: "Edge",
  environmentId: envId,
  vnetId,
  subnetId: vnetId + "/subnets/subnet-a",
  managedNsgId: vnetId.replace(
    "/virtualnetworks/estate",
    "/networksecuritygroups/nsg-a",
  ),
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
const base = ruleBaseSchema.parse({
  zones: [zone],
  rules: [],
  addresses: [],
  services: [],
  serviceGroups: [],
});
const inventory = {
  applicationGatewayV2SubnetIds: [],
  outsideZonePrefixes: [],
  subnets: [
    { id: zone.subnetId, vnetId: zone.vnetId, prefixes: zone.prefixes },
  ],
  vnets: [{ id: zone.vnetId, addressSpaces: ["10.0.0.0/16"], peerings: [] }],
  privateEndpointSubnetIds: [],
};
const web = fileURLToPath(new URL("../../web/dist/", import.meta.url));
let app: Awaited<ReturnType<typeof buildAppServer>>, replica: typeof app;
export async function restartServer(
  which: "app" | "replica",
  overrides: Partial<NonNullable<Parameters<typeof buildAppServer>[1]>>,
  build = buildAppServer,
) {
  await (which === "app" ? app : replica).close();
  const next = await build(web, { ...options, ...overrides });
  await next.ready();
  if (which === "app") app = next;
  else replica = next;
}

// These scenarios drive workers directly, outside Fastify's onClose hooks.
// Vitest can time out a test while its awaited PostgreSQL transaction is still running.
let workerScenario: Promise<void> | undefined;
let preUpgradeDb: typeof db | undefined;
export function deploymentWorkerTest(
  name: string,
  run: () => Promise<void>,
  timeout: number,
) {
  it(
    name,
    () => {
      workerScenario = run();
      return workerScenario;
    },
    timeout,
  );
}

export async function addOnboardingMembership() {
  const subscription = onboardingVnetId.split("/")[2];
  if (!subscription) throw new Error("Missing onboarding subscription");

  await db
    .updateTable("environment")
    .set({
      scope: JSON.stringify({
        kind: "subscriptions",
        subscriptionIds: [subscriptionId, subscription],
      }),
    })
    .where("id", "=", envId)
    .execute();
  await db
    .insertInto("environment_member")
    .values({
      environment_id: envId,
      resource: "/subscriptions/" + subscription,
    })
    .onConflict((conflict) => conflict.doNothing())
    .execute();
}

beforeEach(async ({ task }) => {
  await root.schema.createSchema(schema).execute();
  const previousModule = task.meta.from039a
    ? previous039aModule
    : task.meta.from036
      ? previous036Module
      : task.meta.from034
        ? previous034Module
        : task.meta.from032
          ? previous032Module
          : task.meta.from031
            ? previous031Module
            : undefined;
  if (previousModule) {
    const previous = (await import(
      previousModule("packages/db/dist/index.js")
    )) as { migrate: typeof migrate };
    await previous.migrate(db);
  } else await migrate(db);
  await checkRecovery(db, recoveryProbe);
  await db
    .insertInto("environment")
    .values({
      id: envId,
      name: "Versions",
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
  await db
    .insertInto("environment_member")
    .values({
      environment_id: envId,
      resource: "/subscriptions/" + subscriptionId,
    })
    .execute();
  await db
    .insertInto("rule_base_value")
    .values({
      kind: "zone",
      id: zone.id,
      value: JSON.stringify(zone),
      first_version: 0,
      end_version: null,
    })
    .execute();
  const initial = createTranslationSnapshot(base, inventory);
  await db
    .insertInto("legacy_version_translation")
    .values({
      version: 0,
      inventory: JSON.stringify(inventory),
      nsgs: JSON.stringify(initial.nsgs),
      usage: JSON.stringify(initial.usage),
    })
    .execute();
  const actual = versionWriteState(initial);
  for (const value of actual.nsgs)
    await db
      .insertInto("deployed_state")
      .values({
        environment_id: envId,
        kind: "nsg",
        resource_id: value.managedNsgId,
        value: JSON.stringify(value),
      })
      .execute();
  for (const value of actual.subnets)
    await db
      .insertInto("deployed_state")
      .values({
        environment_id: envId,
        kind: "subnet",
        resource_id: value.subnetId,
        value: JSON.stringify(value),
      })
      .execute();
  // A rolling upgrade begins with the released API serving its own schema.
  // Each compiled Commit worker resolves the pool in that build's WeakMap.
  let build = buildAppServer;
  if (previousModule) {
    const previous = previousModule;
    const api = (await import(previous("apps/server/dist/http.js"))) as {
      buildAppServer: typeof buildAppServer;
    };
    const database = (await import(previous("packages/db/dist/index.js"))) as {
      openDatabase: typeof openDatabase;
    };
    build = api.buildAppServer;
    preUpgradeDb = database.openDatabase(address.href);
  }
  const serving = { ...options, db: preUpgradeDb ?? db };
  app = await build(web, serving);
  replica = await build(web, { ...serving, accessContact: "contact-two" });
  await Promise.all([app.ready(), replica.ready()]);
});
afterEach(async () => {
  if (workerScenario) {
    // The test already reports its own failure. Drain it before closing either server or dropping the schema.
    await Promise.allSettled([workerScenario]);
    workerScenario = undefined;
  }
  await Promise.all([app.close(), replica.close()]);
  await preUpgradeDb?.destroy();
  preUpgradeDb = undefined;
  await root.schema.dropSchema(schema).cascade().execute();
}, 60000);
afterAll(async () => {
  await db.destroy();
  await root.destroy();
});
async function session(id: string, admin = true, groups?: string[]) {
  const token = randomBytes(32).toString("base64url");
  // The authorization query compares auth_time to the database clock.
  const { authenticatedAt } = await db
    .selectNoFrom(sql<Date>`clock_timestamp()`.as("authenticatedAt"))
    .executeTakeFirstOrThrow();
  await replaceSession(
    db,
    undefined,
    {
      session_hash: createHash("sha256").update(token).digest("base64url"),
      tenant_id: tenantId,
      object_id: id,
      display_name: "Editor " + id,
      instance_admin: admin,
      auth_time: authenticatedAt,
    },
    groups,
  );
  return { "__Host-nsgfw-session": token };
}
type Cookies = Awaited<ReturnType<typeof session>>;
export async function approvalKey(
  cookies: Cookies,
  path: string,
  revision: number,
  server = app,
) {
  const read = await server.inject({
    url: path + "/previews/" + String(revision),
    cookies,
  });
  return read.statusCode === 200 && read.body
    ? read.json<{ approvalKey?: string }>().approvalKey
    : undefined;
}
/** Compare the worker's stored result with fresh reads and independently parsed
 * catalogs, forcing the complete placement/dependency comparison. */
export async function checkPersistedPreview(setId: string, revision: number) {
  const source = await loadPreview(
    db,
    { set_id: setId, revision },
    options.paths,
  );
  if (!source) throw Error("Missing Preview source");
  const draft = materializePreview(source);
  const full = computeDraftPreview({
    ...draft,
    candidate: ruleBaseSchema.parse(draft.candidate),
  });
  const {
    rows: [row],
  } = await sql<{ result: unknown; summary: unknown }>`
    select result, summary from change_set_preview where set_id=${setId} and revision=${revision}
  `.execute(db);
  if (!row) throw Error("Missing persisted Preview");
  expect(row.result).toStrictEqual(JSON.parse(JSON.stringify(full)));
  expect(row.summary).toStrictEqual(
    JSON.parse(
      JSON.stringify({
        ...previewSummary(full),
        readBaseVersion: source.baseVersion,
        reviewEngine: engineVersion,
      }),
    ),
  );
  return full;
}

async function readyPreview(cookies: Cookies) {
  await expect
    .poll(
      async () =>
        (
          await app.inject({ url: "/api/change-sets/current/preview", cookies })
        ).json<{ summary: { status: string } | null }>().summary?.status,
      { timeout: 10000 },
    )
    .toBe("ready");
}
async function edit(
  cookies: Cookies,
  id: string,
  name: string,
  verb: "create" | "edit",
  fields: Partial<Rule> = {},
  waitForPreview = true,
) {
  const workspace = (
    await app.inject({ url: "/api/rule-base", cookies })
  ).json<RuleWorkspace>();
  const response = await app.inject({
    url: "/api/rules/" + id,
    method: "PUT",
    cookies,
    headers: { origin },
    payload: {
      verb,
      token: workspace.token,
      rule: {
        id,
        name,
        action: "deny",
        source: [zone.id],
        destination: [anyAddress.id],
        service: [anyService.id],
        owner: { kind: "group", id: "net" },
        enabled: true,
        ticketReference: "",
        comment: "",
        ...fields,
      },
    },
  });
  expect(response.statusCode).toBe(200);
  const result = response.json<RuleWorkspace>();
  if (!result.changeSet) throw new Error("Missing draft");
  if (waitForPreview) await readyPreview(cookies);
  return {
    setId: result.changeSet.id,
    revision: result.changeSet.revision,
    token: result.token,
    description: name + " publication",
    ticket: "NET-4",
  };
}
const post = (
  server: typeof app,
  cookies: Cookies,
  payload: CommitRequest,
  requestOrigin = origin,
) =>
  server.inject({
    url: "/api/versions",
    method: "POST",
    cookies,
    headers: { origin: requestOrigin },
    payload,
  });
export {
  workspace,
  allowCommit,
  addSecondZone,
  previousPublisher,
  address,
  root,
  schema,
  options,
  base,
  subscriptionId,
  vnetId,
  readyPreview,
  app,
  replica,
  db,
  tenantId,
  origin,
  envId,
  inventory,
  zone,
  session,
  edit,
  post,
  type Cookies,
};

async function addSecondZone(
  otherId: string,
  posture = zone.settings.egressPosture,
  armIds = false,
) {
  const otherZone = {
    ...zone,
    id: otherId,
    name: "Second",
    settings: { ...zone.settings, egressPosture: posture },
    subnetId: armIds ? zone.subnetId + "-b" : "subnet-b",
    managedNsgId: armIds ? zone.managedNsgId + "-b" : "nsg-b",
    prefixes: ["10.0.1.0/24"],
  };
  await db
    .insertInto("rule_base_value")
    .values({
      id: otherId,
      kind: "zone",
      value: JSON.stringify(otherZone),
      first_version: 0,
      end_version: null,
    })
    .execute();
  const facts = {
    ...inventory,
    subnets: [
      ...inventory.subnets,
      { id: otherZone.subnetId, vnetId, prefixes: otherZone.prefixes },
    ],
  };
  const snapshot = createTranslationSnapshot(
    { ...base, zones: [zone, otherZone] },
    facts,
  );
  await db
    .updateTable("legacy_version_translation")
    .set({
      inventory: JSON.stringify(facts),
      nsgs: JSON.stringify(snapshot.nsgs),
      usage: JSON.stringify(snapshot.usage),
    })
    .where("version", "=", 0)
    .execute();
  const actual = versionWriteState(snapshot);
  await db
    .insertInto("deployed_state")
    .values([
      ...actual.nsgs
        .filter((n) => n.managedNsgId === otherZone.managedNsgId)
        .map((n) => ({
          kind: "nsg" as const,
          resource_id: n.managedNsgId,
          value: JSON.stringify(n),
          environment_id: envId,
        })),
      ...actual.subnets
        .filter((s) => s.subnetId === otherZone.subnetId)
        .map((s) => ({
          kind: "subnet" as const,
          resource_id: s.subnetId,
          value: JSON.stringify(s),
          environment_id: envId,
        })),
    ])
    .execute();
}

const workspace = async (cookies: Cookies) =>
  (await app.inject({ url: "/api/rule-base", cookies })).json<RuleWorkspace>();
async function allowCommit(cookies: Cookies) {
  const result = await app.inject({
    url: "/api/instance/approval",
    method: "PUT",
    cookies,
    headers: { origin },
    payload: { level: "none" },
  });
  expect(result.statusCode).toBe(204);
}

function previousPublisher(number: number, request: CommitRequest) {
  return {
    tool_path_review: JSON.stringify({ reviewKey: "0".repeat(64) }),
    number,
    set_id: request.setId,
    revision: request.revision,
    edit_token: request.token,
    actor_name: "Previous replica",
    engine_version: "1.0.0",
    description: request.description,
    ticket: "",
  };
}

export async function expireWhileBlocked<T>(
  actor: { id: string; cookies: Cookies },
  expiry: "session" | "membership",
  lock: import("kysely").RawBuilder<unknown>,
  request: () => PromiseLike<T>,
) {
  let pending: Promise<T> | undefined;
  try {
    await db.transaction().execute(async (holder) => {
      await lock.execute(holder);
      const { pid } = await holder
        .selectNoFrom(sql<number>`pg_backend_pid()`.as("pid"))
        .executeTakeFirstOrThrow();
      const { deadline } = await db
        .selectNoFrom(
          sql<Date>`clock_timestamp()+interval '1800 milliseconds'`.as(
            "deadline",
          ),
        )
        .executeTakeFirstOrThrow();
      const changed =
        expiry === "session"
          ? await sql`update auth_session set expires_at=${deadline}
          where tenant_id=${tenantId} and session_hash=${createHash("sha256").update(actor.cookies["__Host-nsgfw-session"]).digest("base64url")}`.execute(
              db,
            )
          : await sql`update bearer_membership set checked_at=${deadline}::timestamptz-interval '15 minutes'
          where tenant_id=${tenantId} and object_id=${actor.id}::uuid`.execute(
              db,
            );
      expect(changed.numAffectedRows).toBe(1n);
      pending = Promise.resolve(request());
      const blocked = async () =>
        (
          await sql<{ pid: number; observed: Date }>`
          select pid, clock_timestamp() observed from pg_stat_activity
          where ${pid}::int=any(pg_blocking_pids(pid))`.execute(db)
        ).rows[0];
      await expect.poll(blocked, { timeout: 10000 }).toBeDefined();
      const waiter = await blocked();
      expect(
        waiter?.observed.getTime(),
        "request blocked before expiry",
      ).toBeLessThan(deadline.getTime());
      await sql`select pg_sleep_until(${deadline}::timestamptz + interval '50 milliseconds')`.execute(
        holder,
      );
      const { released } = await holder
        .selectNoFrom(sql<Date>`clock_timestamp()`.as("released"))
        .executeTakeFirstOrThrow();
      expect(released.getTime(), "release after expiry").toBeGreaterThan(
        deadline.getTime(),
      );
      expect((await blocked())?.pid, "request still blocked after expiry").toBe(
        waiter?.pid,
      );
      console.info("HTTP authorization expired while blocked", {
        expiry,
        blocker: pid,
        waiter,
        deadline,
        released,
      });
    });
  } catch (error) {
    await pending;
    throw error;
  }
  if (!pending) throw new Error("Missing blocked HTTP request");
  return pending;
}
