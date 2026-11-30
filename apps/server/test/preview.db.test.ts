import { checkRecovery } from "@nsgfw/db";
import { recoveryProbe } from "../../../scripts/test-recovery-probe.ts";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { beforeAll, afterAll, expect, it } from "vitest";
import {
  createPreviewLoader,
  openDatabase,
  migrate,
  replaceSession,
  claimPreview,
  renewPreview,
  finishPreview,
  releasePreview,
} from "@nsgfw/db";
import {
  anyService,
  ruleBaseSchema,
  zoneSchema,
  type Rule,
} from "@nsgfw/model";
import {
  createTranslationSnapshot,
  versionWriteState,
  type DraftPreview,
  type PreviewSummary,
} from "@nsgfw/engine";
import { buildAppServer } from "../src/http.js";
import type { RuleWorkspace } from "../../web/src/rule-api.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL required for Preview integration");
const root = openDatabase(url, "migrate"),
  schema = "preview_" + randomUUID().replaceAll("-", "");
const scoped = new URL(url);
scoped.searchParams.set("options", "-c search_path=" + schema);
const db = openDatabase(scoped.href),
  origin = "https://preview.example.test",
  tenantId = randomUUID(),
  envId = randomUUID();
const zone = zoneSchema.parse({
  id: "private",
  name: "Private",
  environmentId: envId,
  vnetId: "v",
  subnetId: "subnet",
  managedNsgId: "nsg",
  prefixes: ["10.19.0.0/24"],
  settings: {
    extraPrefixes: [],
    egressPosture: "strict",
    inheritedDefaults: {
      inboundFromVirtualNetwork: false,
      outboundToVirtualNetwork: false,
      outboundToInternet: false,
    },
  },
});
const tag = {
  id: "internet",
  kind: "serviceTag" as const,
  name: "Internet",
  tag: "Internet",
};
const base = ruleBaseSchema.parse({
  zones: [zone],
  rules: [],
  addresses: [tag],
  services: [],
  serviceGroups: [],
});
const inventory = {
  applicationGatewayV2SubnetIds: [],
  outsideZonePrefixes: [],
  privateEndpointSubnetIds: [],
};
const sample: Rule = {
  id: "edited",
  name: "HTTP",
  source: [zone.id],
  destination: [tag.id],
  service: [anyService.id],
  action: "allow",
  enabled: true,
  owner: { kind: "group", id: "network" },
  comment: "",
  ticketReference: "",
};
const options = {
  db,
  origin,
  tenantId,
  accessContact: "",
  identityProvider: {
    authorizationUrl() {
      throw new Error("Unused");
    },
    redeem() {
      throw new Error("Unused");
    },
  },
};
let app: Awaited<ReturnType<typeof buildAppServer>>, replica: typeof app;
type Cookies = Record<string, string>;
async function session(id: string) {
  const token = randomBytes(32).toString("base64url");
  await replaceSession(db, undefined, {
    session_hash: createHash("sha256").update(token).digest("base64url"),
    tenant_id: tenantId,
    object_id: id,
    display_name: id,
    instance_admin: true,
  });
  return { "__Host-nsgfw-session": token };
}
beforeAll(async () => {
  await root.schema.createSchema(schema).execute();
  await migrate(db);
  await checkRecovery(db, recoveryProbe);
  await db
    .insertInto("environment")
    .values({
      id: envId,
      name: "Lab",
      tenant_id: tenantId,
      scope: JSON.stringify({ kind: "subscriptions", subscriptionIds: [] }),
      deployment_mode: "ARM",
      nsg_pattern: "nsg-{subnet}",
      resource_group_pattern: "{vnetResourceGroup}",
      inventory: "verified",
      checked_at: new Date(),
      next_check_at: new Date(),
    })
    .execute();
  await db
    .insertInto("rule_base_value")
    .values([
      {
        kind: "zone",
        id: zone.id,
        value: JSON.stringify(zone),
        first_version: 0,
        end_version: null,
      },
      {
        kind: "address",
        id: tag.id,
        value: JSON.stringify(tag),
        first_version: 0,
        end_version: null,
      },
    ])
    .execute();
  const captured = createTranslationSnapshot(base, inventory),
    actual = versionWriteState(captured);
  await db
    .insertInto("legacy_version_translation")
    .values({
      version: 0,
      inventory: JSON.stringify(inventory),
      nsgs: JSON.stringify(captured.nsgs),
      usage: JSON.stringify(captured.usage),
    })
    .execute();
  await db
    .insertInto("deployed_state")
    .values([
      ...actual.nsgs.map((n) => ({
        kind: "nsg" as const,
        environment_id: envId,
        resource_id: n.managedNsgId,
        value: JSON.stringify(n),
      })),
      ...actual.subnets.map((s) => ({
        kind: "subnet" as const,
        environment_id: envId,
        resource_id: s.subnetId,
        value: JSON.stringify(s),
      })),
    ])
    .execute();
  app = await buildAppServer(undefined, options);
  replica = await buildAppServer(undefined, options);
  await Promise.all([app.ready(), replica.ready()]);
});
afterAll(async () => {
  await Promise.all([app.close(), replica.close()]);
  await db.destroy();
  await root.schema.dropSchema(schema).ifExists().cascade().execute();
  await root.destroy();
});
const summaryUrl = "/api/change-sets/current/preview";
const workspace = async (cookies: Cookies) =>
  (await app.inject({ url: "/api/rule-base", cookies })).json<RuleWorkspace>();
async function edit(
  cookies: Cookies,
  token: string,
  r: Rule,
  verb: "create" | "edit",
) {
  const response = await app.inject({
    url: "/api/rules/" + r.id,
    method: "PUT",
    cookies,
    headers: { origin },
    payload: { verb, token, rule: r },
  });
  expect(response.statusCode).toBe(200);
  return response.json<RuleWorkspace>();
}
async function summary(cookies: Cookies) {
  return (await replica.inject({ url: summaryUrl, cookies })).json<{
    setId: string;
    revision: number;
    summary: PreviewSummary | null;
    token: string;
  } | null>();
}
async function waitFor(cookies: Cookies, status: "ready" | "blocked") {
  await expect
    .poll(async () => (await summary(cookies))?.summary?.status, {
      timeout: 12000,
      interval: 80,
    })
    .toBe(status);
}

it("debounces across API replicas, caches immutable revisions, and isolates another author's Review", async () => {
  const owner = await session("owner"),
    other = await session("other");
  expect((await app.inject({ url: summaryUrl })).statusCode).toBe(401);
  expect(await summary(owner)).toBeNull();
  const first = await edit(
    owner,
    (await workspace(owner)).token,
    sample,
    "create",
  );
  const last = await edit(
    owner,
    first.token,
    { ...sample, name: "HTTPS" },
    "edit",
  );
  const pending = await summary(owner);
  expect(pending).toMatchObject({
    revision: 2,
    summary: null,
    token: last.token,
  });
  await waitFor(owner, "ready");
  const done = await summary(owner);
  expect(done?.summary).toMatchObject({ edits: 2, nsgs: 1, steps: 1 });
  const path = "/api/change-sets/" + String(done?.setId) + "/previews/";
  expect(
    (await app.inject({ url: path + "1", cookies: owner })).statusCode,
  ).toBe(404);
  const historical = await replica.inject({ url: path + "2", cookies: owner });
  const result = historical.json<{ artifact: DraftPreview }>().artifact;
  expect(result.edits.map((e) => e.name)).toEqual(["HTTP", "HTTPS"]);
  expect(result).toMatchObject({
    status: "ready",
    preview: {
      nsgs: [
        {
          managedNsgId: "nsg",
          rules: [{ kind: "added", after: { direction: "outbound" } }],
        },
      ],
      associations: [],
    },
  });
  expect(await summary(other)).toBeNull();
  expect(
    (await app.inject({ url: path + "2", cookies: other })).statusCode,
  ).toBe(404);
  const third = await edit(
    owner,
    last.token,
    { ...sample, name: "Again" },
    "edit",
  );
  expect(
    (
      await app.inject({
        url: "/api/change-sets/current",
        method: "DELETE",
        payload: { token: third.token },
        headers: { origin },
        cookies: owner,
      })
    ).statusCode,
  ).toBe(204);
  expect(await summary(owner)).toBeNull();
  expect((await app.inject({ url: path + "2", cookies: owner })).body).toBe(
    historical.body,
  );
  expect(
    (await replica.inject({ url: path + "3", cookies: owner })).statusCode,
  ).toBe(404);
}, 20000);

it("warms a loader with the retained inputs its first claim reuses", async () => {
  const owner = await session("warm");
  const draft = await edit(
    owner,
    (await workspace(owner)).token,
    { ...sample, id: "warm", name: "Warm" },
    "create",
  );
  if (!draft.changeSet) throw new Error("Missing Change set");
  const loader = createPreviewLoader(db);
  const warmed = await loader.warm(tenantId);
  if (!warmed) throw new Error("Missing head Version");
  expect(Object.isFrozen(warmed.base)).toBe(true);
  expect(warmed.resources.length).toBeGreaterThan(0);
  const source = await loader({
    set_id: draft.changeSet.id,
    revision: draft.changeSet.revision,
  });
  expect(source?.base).toBe(warmed.base);
  expect(source?.resources).toBe(warmed.resources);
  expect(source?.stored).toEqual(warmed.pinned?.stored);
  expect((await createPreviewLoader(db).warm(randomUUID()))?.resources).toEqual(
    [],
  );
});

it("fences a superseded worker and recovers the newest revision after its worker lease expires", async () => {
  const owner = await session("recovery");
  const disabled = { ...sample, enabled: false };
  const first = await edit(
    owner,
    (await workspace(owner)).token,
    disabled,
    "create",
  );
  if (!first.changeSet) throw new Error("Missing Change set");
  const setId = first.changeSet.id;
  type Claims = {
    preview_request: { set_id: string; due_at: Date; claim_until: Date };
  };
  async function takeClaim() {
    // Make this request due with its row locked. The API replicas cannot win
    // our claim before this transaction commits.
    const job = await db.transaction().execute(async (trx) => {
      await trx
        .$extendTables<Claims>()
        .updateTable("preview_request")
        .set({ due_at: new Date(0) })
        .where("set_id", "=", setId)
        .execute();
      return claimPreview(trx);
    });
    if (!job || job.set_id !== setId) throw new Error("Missing fixture claim");
    return job;
  }
  const stale = await takeClaim();
  await edit(
    owner,
    first.token,
    { ...disabled, name: "Renamed disabled Rule" },
    "edit",
  );
  const abandoned = await takeClaim();
  expect(abandoned.claim).not.toBe(stale.claim);
  expect(await renewPreview(db, stale)).toBe(false);
  expect(
    await finishPreview(db, stale, {
      status: "blocked",
      reason: "invalidInputs",
      edits: [],
    }),
  ).toBe(false);
  await releasePreview(db, stale);
  await db
    .$extendTables<Claims>()
    .updateTable("preview_request")
    .set({ claim_until: new Date(0) })
    .where("set_id", "=", setId)
    .execute();
  await waitFor(owner, "ready");
  expect((await summary(owner))?.summary).toMatchObject({
    edits: 2,
    nsgs: 0,
    steps: 0,
  });
  expect(await renewPreview(db, abandoned)).toBe(false);
  expect(
    (
      await app.inject({
        url: "/api/change-sets/" + setId + "/previews/1",
        cookies: owner,
      })
    ).statusCode,
  ).toBe(404);
}, 20000);

it("publishes a blocking Azure quota finding with the exact measured count", async () => {
  const owner = await session("quota");
  // A Version at the custom-rule quota accepts a rename. One additional
  // single-direction Rule pushes the candidate past the pinned limit.
  const nsg = createTranslationSnapshot(base, inventory).nsgs[0];
  if (!nsg) throw new Error("Missing fixture NSG");
  const count = 1994 - nsg.inbound.length - nsg.outbound.length;
  const rules = Array.from({ length: count }, (_, i) => ({
    ...sample,
    id: "r" + String(i).padStart(4, "0"),
  }));
  await db.insertInto("rule_base_version").values({ number: 1 }).execute();
  await db
    .insertInto("rule_base_value")
    .values(
      rules.map((r) => ({
        kind: "rule" as const,
        id: r.id,
        value: JSON.stringify(r),
        first_version: 1,
        end_version: null,
      })),
    )
    .execute();
  const baseline = createTranslationSnapshot({ ...base, rules }, inventory);
  await db
    .insertInto("legacy_version_translation")
    .values({
      version: 1,
      inventory: JSON.stringify(inventory),
      nsgs: JSON.stringify(baseline.nsgs),
      usage: JSON.stringify(baseline.usage),
    })
    .execute();
  const w = await workspace(owner);
  await edit(owner, w.token, sample, "create");
  await waitFor(owner, "blocked");
  const report = await summary(owner);
  expect(report?.summary?.limits).toContainEqual(
    expect.objectContaining({
      code: "limit",
      managedNsgId: "nsg",
      limit: "rulesPerNsg",
      count: 1995,
      maximum: 1994,
    }),
  );
}, 25000);
