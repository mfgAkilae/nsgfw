import { createServer } from "node:http";
import { commitPrecheck } from "../src/deployment-precheck.js";
import { Worker } from "node:worker_threads";
import { EventEmitter, once } from "node:events";
import type { ArmWrite } from "@nsgfw/db";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  openDatabase,
  migrateJobQueue,
  startInstanceWorker,
  sharedReadBudget,
  migrate,
  replaceSession,
  historyDraft,
  type AuditEntry,
  saveNetworkRead,
  type CommitRequest,
  type VersionHeader,
} from "@nsgfw/db";
import {
  ruleBaseSchema,
  zoneSchema,
  anyAddress,
  anyService,
  type Rule,
} from "@nsgfw/model";
import {
  createTranslationSnapshot,
  versionWriteState,
  engineVersion,
  type ManagedNsg,
  type DraftPreview,
} from "@nsgfw/engine";
import { armDeploymentJobs } from "../src/arm-deployment.js";
import { deploymentArm, type EnvironmentAccess } from "@nsgfw/azure";
import {
  deploymentFixture,
  loopbackReadTransport,
} from "../../../packages/azure/test/deployment-fixture.js";
import { fakeCredential } from "../../../packages/azure/test/inventory-fixture.js";
import { buildAppServer } from "../src/http.js";
import type { RuleWorkspace } from "../../web/src/rule-api.js";
import type { ZoneProposal } from "@nsgfw/model/inventory";
import {
  onboardingFixture,
  vnetId as onboardingVnetId,
} from "../../../e2e/onboarding-fixture.js";

// Version reads use committed database state. An external call is a test failure.
vi.mock("@nsgfw/azure", async (original) => ({
  ...(await original<typeof import("@nsgfw/azure")>()),
  armCredential() {
    throw new Error("Only the fixture credential is available.");
  },
}));
vi.mock("@nsgfw/git", () => ({}));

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
  db,
  tenantId,
  origin,
  accessContact: "contact-one",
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
  subnetId: "subnet-a",
  managedNsgId: "nsg-a",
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
let app: Awaited<ReturnType<typeof buildAppServer>>, replica: typeof app;
beforeEach(async () => {
  await root.schema.createSchema(schema).execute();
  await migrate(db);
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
  app = await buildAppServer(undefined, options);
  replica = await buildAppServer(undefined, {
    ...options,
    accessContact: "contact-two",
  });
  await Promise.all([app.ready(), replica.ready()]);
});
afterEach(async () => {
  await Promise.all([app.close(), replica.close()]);
  await root.schema.dropSchema(schema).cascade().execute();
});
afterAll(async () => {
  await db.destroy();
  await root.destroy();
});
async function session(id: string, admin = true) {
  const token = randomBytes(32).toString("base64url");
  await replaceSession(db, undefined, {
    session_hash: createHash("sha256").update(token).digest("base64url"),
    tenant_id: tenantId,
    object_id: id,
    display_name: "Editor " + id,
    instance_admin: admin,
  });
  return { "__Host-nsgfw-session": token };
}
type Cookies = Awaited<ReturnType<typeof session>>;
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
it("downloads stable historical policy and only the recorded public settings through REST", async () => {
  const owner = await session("exporter");
  const download = (number: number, server = app) =>
    server.inject({
      url: `/api/versions/${String(number)}/export`,
      cookies: owner,
    });
  const get = (url: string, cookies: Cookies) => app.inject({ url, cookies });
  expect((await app.inject("/api/versions/0/export")).statusCode).toBe(401);
  expect(
    (await get("/api/versions/0/export", await session("guest", false)))
      .statusCode,
  ).toBe(403);
  for (const invalid of ["-1", "1.5", "v1", "2147483648"])
    expect(
      (await get(`/api/versions/${invalid}/export`, owner)).statusCode,
    ).toBe(400);
  expect((await download(999)).statusCode).toBe(404);

  const addressObject = {
    kind: "ip",
    id: "host",
    name: "Local host",
    address: "10.0.0.5",
  };
  await db
    .insertInto("rule_base_value")
    .values({
      kind: "address",
      id: addressObject.id,
      first_version: 0,
      end_version: null,
      value: JSON.stringify(addressObject),
    })
    .execute();
  await db
    .updateTable("legacy_version_translation")
    .set({ internal_address_space: JSON.stringify(["10.0.0.0/8"]) })
    .where("version", "=", 0)
    .execute();
  const genesis = await download(0);
  expect(genesis.json()).toMatchObject({
    format: 1,
    version: 0,
    engine: null,
    commit: null,
    rules: [],
    placements: [],
    folders: [],
    zones: [zone],
    objects: [addressObject],
    instanceSettings: { internalAddressSpace: ["10.0.0.0/8"] },
    generatedNsgs: [expect.objectContaining({ managedNsgId: "nsg-a" })],
  });
  expect(
    genesis.json<{ instanceSettings: unknown }>().instanceSettings,
  ).toEqual({
    internalAddressSpace: ["10.0.0.0/8"],
  });

  const approval = (level: string) =>
    app.inject({
      url: "/api/instance/approval",
      method: "PUT",
      headers: { origin },
      cookies: owner,
      payload: { level },
    });
  expect((await approval("none")).statusCode).toBe(204);
  const one = await edit(owner, "r-a", "First policy", "create");
  expect((await post(app, owner, one)).statusCode).toBe(201);
  const v1 = await download(1);
  expect(v1.statusCode).toBe(200);
  expect(v1.headers["content-type"]).toMatch(/^application\/json/);
  expect(v1.headers["content-disposition"]).toBe(
    'attachment; filename="nsgfw-v1.json"',
  );
  expect(v1.headers["cache-control"]).toBe("no-store");
  const document = v1.json<{
    commit: { committedAt: string };
    generatedNsgs: ManagedNsg[];
  }>();
  expect(document.commit.committedAt).toMatch(/Z$/);
  expect(document.generatedNsgs).toHaveLength(1);
  const nsg = document.generatedNsgs[0];
  expect(nsg).toMatchObject({
    zoneId: zone.id,
    managedNsgId: zone.managedNsgId,
  });
  const compiled = nsg?.outbound.find(
    (rule) => rule.origin.kind === "rule" && rule.origin.ruleId === "r-a",
  );
  expect(compiled?.name).toMatch(/^nsgfw-/);
  expect(compiled?.priority).toBeGreaterThan(0);
  expect(document).toEqual({
    format: 1,
    version: 1,
    engine: engineVersion,
    commit: {
      actor: "Editor exporter",
      actorId: "exporter",
      description: one.description,
      ticket: one.ticket,
      revision: one.revision,
      setId: one.setId,
      committedAt: document.commit.committedAt,
    },
    rules: [
      expect.objectContaining({
        id: "r-a",
        name: "First policy",
        source: [zone.id],
        destination: [anyAddress.id],
        service: [anyService.id],
      }),
    ],
    objects: [addressObject],
    zones: [zone],
    folders: [],
    placements: [{ ruleId: "r-a", position: 0, folderId: null }],
    instanceSettings: {
      accessContact: "contact-one",
      approvalLevel: "none",
      tenantId,
      publicOrigin: origin,
      toolClientId: null,
      toolSubnetIds: [],
      internalAddressSpace: ["10.0.0.0/8"],
      managementPorts: [22, 3389, 5985, 5986].map((port) => ({
        protocol: "tcp",
        port,
      })),
      fanOutThreshold: 100,
      settleSeconds: 10,
      privateEndpointSettleSeconds: 30,
      alertChannel: null,
    },
    generatedNsgs: document.generatedNsgs,
  });
  expect(v1.body).not.toContain(owner["__Host-nsgfw-session"]);
  expect(v1.body).not.toContain("fixture-only-identity-credential");
  expect(v1.body).not.toContain(one.token);
  expect((await approval("four-eyes")).statusCode).toBe(204);
  expect((await download(1, replica)).body).toBe(v1.body);
  expect((await approval("none")).statusCode).toBe(204);
  const two = await edit(owner, "r-a", "Second policy", "edit");
  expect((await post(replica, owner, two)).statusCode).toBe(201);
  expect((await download(2)).json()).toMatchObject({
    version: 2,
    instanceSettings: { accessContact: "contact-two" },
    rules: [{ name: "Second policy" }],
  });
  expect((await download(1)).body).toBe(v1.body);
  expect((await download(0)).body).toBe(genesis.body);
}, 30000);

it("exports a genesis Version even when no translation or settings were recorded", async () => {
  await db
    .deleteFrom("legacy_version_translation")
    .where("version", "=", 0)
    .execute();
  const response = await app.inject({
    url: "/api/versions/0/export",
    cookies: await session("admin"),
  });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({
    version: 0,
    instanceSettings: {},
    generatedNsgs: null,
  });
});

it("projects only the public fields of historical settings", async () => {
  const history = db.$extendTables<{
    version_fact: {
      kind: string;
      id: string;
      value: string;
      first_version: number;
    };
  }>();
  const webhook = {
    kind: "webhook",
    format: "json",
    secretName: "nsgfw-alert",
  };
  const secret = "fixture-only-private-value";
  await history
    .insertInto("version_fact")
    .values([
      {
        kind: "setting",
        id: "alertChannel",
        first_version: 0,
        value: JSON.stringify({ ...webhook, url: secret, token: secret }),
      },
      {
        kind: "setting",
        id: "privateKey",
        first_version: 0,
        value: JSON.stringify(secret),
      },
    ])
    .execute();
  const response = await app.inject({
    url: "/api/versions/0/export",
    cookies: await session("admin"),
  });
  expect(response.statusCode).toBe(200);
  expect(
    response.json<{ instanceSettings: unknown }>().instanceSettings,
  ).toEqual({ alertChannel: webhook });
  expect(response.body).not.toContain(secret);
});

it("onboards from authoritative inventory, revises changed pins, and preserves the approved subnet through later Versions", async () => {
  const owner = await session("zone-author"),
    other = await session("other-zone-author");
  const observed = onboardingFixture(),
    blue = onboardingVnetId + "/subnets/blue",
    green = onboardingVnetId + "/subnets/green";
  const observe = () => saveNetworkRead(db, envId, 1, observed);
  await db
    .updateTable("environment")
    .set({
      nsg_pattern: "edge-{vnet}-{subnet}-{region}",
      resource_group_pattern: "{vnetResourceGroup}",
    })
    .where("id", "=", envId)
    .execute();
  await observe();
  const exportVersion = async (number: number) => {
    const response = await app.inject({
      url: "/api/versions/" + String(number) + "/export",
      cookies: owner,
    });
    expect(response.statusCode).toBe(200);
    return response;
  };
  const initialExport = (await exportVersion(0)).body;
  await app.inject({
    url: "/api/instance/approval",
    method: "PUT",
    headers: { origin },
    cookies: owner,
    payload: { level: "none" },
  });
  const propose = (subnetId: string, cookies = owner, environmentId = envId) =>
    app.inject({
      url:
        "/api/zones/onboarding?" +
        new URLSearchParams({ environmentId, subnetId }).toString(),
      cookies,
    });
  const send = (payload: Record<string, unknown>) =>
    app.inject({
      url: "/api/zones/onboarding",
      method: "POST",
      cookies: owner,
      headers: { origin },
      payload,
    });
  const payload = (
    subnetId: string,
    p: ZoneProposal,
    name: string,
    includeDns = true,
  ) => ({
    environmentId: envId,
    subnetId,
    token: p.token,
    proposalKey: p.proposalKey,
    name,
    includeDns,
    egressPosture: "strict",
  });
  expect((await propose(blue, owner, randomUUID())).statusCode).toBe(409);
  const proposal = (await propose(blue)).json<ZoneProposal>();
  expect(proposal).toMatchObject({
    name: "blue",
    nsgName: "edge-Spoke-blue-eastus",
    needsNsgName: false,
    dnsServers: ["10.26.0.4", "10.26.0.5"],
  });
  expect((await send(payload(blue, proposal, " EDGE "))).json()).toMatchObject({
    reason: "zoneNameTaken",
  });
  expect(
    (
      await send({
        ...payload(blue, proposal, "Workload"),
        nsgName: "bad name",
      })
    ).json(),
  ).toMatchObject({ reason: "invalidNsgName" });
  const blueSubnet = observed.subnets.find((s) => s.id === blue);
  if (!blueSubnet) throw new Error("Missing fixture subnet");
  expect(
    (
      await send({
        ...payload(blue, proposal, "Workload"),
        nsgName: "other-valid-name",
      })
    ).json(),
  ).toEqual({ reason: "invalidNsgName" });
  if (!observed.naming?.resourceGroups[0])
    throw new Error("Missing naming inventory");
  observed.naming.nsgIds.push(
    observed.naming.resourceGroups[0] +
      "/providers/Microsoft.Network/networkSecurityGroups/" +
      proposal.nsgName,
  );
  await observe();
  expect((await send(payload(blue, proposal, "Workload"))).json()).toEqual({
    reason: "staleZoneProposal",
  });
  expect((await propose(blue)).json<ZoneProposal>().needsNsgName).toBe(true);
  observed.naming.nsgIds.pop();
  blueSubnet.nsgId = "existing-nsg";
  await observe();
  expect(
    (await send(payload(blue, proposal, "Workload"))).json(),
  ).toMatchObject({ reason: "candidateUnavailable" });
  blueSubnet.nsgId = null;
  blueSubnet.prefixes = ["10.26.9.0/24"];
  await observe();
  expect(
    (await send(payload(blue, proposal, "Workload"))).json(),
  ).toMatchObject({ reason: "staleZoneProposal" });
  const input = payload(
    blue,
    (await propose(blue)).json<ZoneProposal>(),
    "Workload",
  );
  async function withoutAudit(work: () => Promise<unknown>) {
    await db.schema
      .alterTable("audit_entry")
      .renameTo("audit_fixture_unavailable")
      .execute();
    try {
      await work();
    } finally {
      await db.schema
        .alterTable("audit_fixture_unavailable")
        .renameTo("audit_entry")
        .execute();
    }
  }
  await withoutAudit(async () => {
    expect((await send(input)).statusCode).toBe(500);
    expect(
      await db.selectFrom("zone_operation").select("zone_id").execute(),
    ).toEqual([]);
    expect(await db.selectFrom("change_set").select("id").execute()).toEqual(
      [],
    );
  });
  const pair = await Promise.all([send(input), send(input)]);
  expect(pair.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  const draft = pair.find((r) => r.statusCode === 200)?.json<RuleWorkspace>();
  const added = draft?.zones.find((z) => z.name === "Workload");
  if (!draft || !added) throw new Error("Missing onboarded Zone");
  const scoped = [
    "environment:" + envId,
    "vnet:" + added.vnetId,
    "zone:" + added.id,
  ].sort();
  const events = async (kind: string) =>
    (
      await app.inject({
        url: "/api/audit-log?kind=" + kind,
        cookies: owner,
      })
    ).json<{ entries: AuditEntry[] }>().entries;
  const edits = (await events("changeSets")).filter(
    (e) => e.action === "onboardZone",
  );
  expect(edits).toMatchObject([
    {
      actorId: "zone-author",
      actor: "Editor zone-author",
      setId: draft.changeSet?.id,
      scopes: scoped,
      result: "success",
    },
  ]);
  expect(
    (await events("failed")).find((e) => e.reason === "staleZoneProposal"),
  ).toMatchObject({
    action: "onboardZone",
    actorId: "zone-author",
    setId: null,
    scopes: ["environment:" + envId, "vnet:" + added.vnetId],
    result: "HTTP 409",
  });
  expect(added).toMatchObject({
    subnetId: blue,
    prefixes: ["10.26.9.0/24"],
    settings: { egressPosture: "strict" },
  });
  expect(draft.rules).toHaveLength(1);
  const dns = draft.rules[0];
  expect(dns).toMatchObject({ source: [added.id], action: "allow" });
  expect(
    draft.objects.filter(
      (o) => o.kind === "service" && dns?.service.includes(o.id),
    ),
  ).toMatchObject([
    { protocol: "udp", ports: { from: 53, to: 53 } },
    { protocol: "tcp", ports: { from: 53, to: 53 } },
  ]);
  expect(
    draft.objects.filter(
      (o) => o.kind === "ip" && dns?.destination.includes(o.id),
    ),
  ).toMatchObject([{ address: "10.26.0.4" }, { address: "10.26.0.5" }]);
  expect(
    (
      await app.inject({ url: "/api/rule-base", cookies: other })
    ).json<RuleWorkspace>().zones,
  ).toEqual([zone]);
  const current = async () =>
    (
      await app.inject({
        url: "/api/change-sets/current/preview",
        cookies: owner,
      })
    ).json<{
      setId: string;
      token: string;
      revision: number;
      summary: { status: string } | null;
    }>();
  const ready = async () => {
    await expect
      .poll(async () => (await current()).summary?.status, { timeout: 10000 })
      .toBe("ready");
    return { ...(await current()), description: "Workload onboarding" };
  };
  const readArtifact = async (d: { setId: string; revision: number }) =>
    (
      await app.inject({
        cookies: owner,
        url: "/api/change-sets/" + d.setId + "/previews/" + String(d.revision),
      })
    ).json<{ artifact: DraftPreview }>().artifact;
  const first = await ready();
  const before = await readArtifact(first);
  expect(
    before.edits.find((e) => e.kind === "zone")?.pins?.subnet?.prefixes,
  ).toEqual(["10.26.9.0/24"]);
  if (before.status !== "ready")
    throw new Error("Expected a ready onboarding Preview");
  const nsg = before.preview.nsgs.find(
    (n) => n.managedNsgId === added.managedNsgId,
  );
  expect(
    nsg?.rules.flatMap((r) => ("after" in r ? [r.after.rule.name] : [])),
  ).toEqual(
    expect.arrayContaining([
      "nsgfw-platform-lb",
      "nsgfw-denyall-in",
      "nsgfw-denyall-out",
    ]),
  );
  expect(before.preview.associations).toMatchObject([
    {
      kind: "added",
      after: { subnetId: blue, managedNsgId: added.managedNsgId },
    },
  ]);
  const publish = (d: typeof first) =>
    post(app, owner, {
      revision: d.revision,
      token: d.token,
      setId: d.setId,
      description: d.description,
    });
  blueSubnet.nsgId = "newly-associated";
  await observe();
  expect((await publish(first)).json()).toEqual({
    reason: "candidateUnavailable",
  });
  blueSubnet.nsgId = null;
  blueSubnet.prefixes = ["10.26.10.0/24"];
  await observe();
  await withoutAudit(async () => {
    expect((await publish(first)).statusCode).toBe(500);
    expect(
      await db.selectFrom("zone_pin_revision").select("zone_id").execute(),
    ).toEqual([]);
    expect((await current()).revision).toBe(first.revision);
  });
  expect((await publish(first)).json()).toEqual({ reason: "previewChanged" });
  const revised = await ready();
  expect(
    (await events("changeSets")).filter(
      (e) => e.action === "refreshOnboardingPins",
    ),
  ).toMatchObject([
    {
      actorId: "zone-author",
      actor: "Editor zone-author",
      setId: first.setId,
      scopes: scoped,
      result: "newRevision",
    },
  ]);
  expect(
    (await events("failed")).find(
      (e) => e.reason === "candidateUnavailable" && e.action === "commit",
    ),
  ).toMatchObject({
    actorId: "zone-author",
    setId: first.setId,
    scopes: scoped,
    result: "HTTP 409",
  });
  expect(revised.revision).toBeGreaterThan(first.revision);
  expect(
    (await readArtifact(revised)).edits.find((e) => e.kind === "zone")?.pins
      ?.subnet?.prefixes,
  ).toEqual(["10.26.10.0/24"]);
  expect(await readArtifact(first)).toEqual(before);
  expect((await publish(revised)).statusCode).toBe(201);
  expect((await publish(revised)).statusCode).toBe(200);
  const committed = (
    await app.inject({ url: "/api/rule-base", cookies: other })
  ).json<RuleWorkspace>();
  expect(committed.addresses).toContainEqual({
    id: added.id,
    name: "Workload",
  });
  const historical = async (version: number) =>
    (
      await db
        .selectFrom("version_translation")
        .select("inventory")
        .where("version", "=", version)
        .executeTakeFirstOrThrow()
    ).inventory;
  const firstExport = await exportVersion(1);
  expect(firstExport.json<{ zones: unknown[] }>().zones).toContainEqual(
    expect.objectContaining({
      id: added.id,
      subnetId: blue,
      managedNsgId: added.managedNsgId,
      prefixes: ["10.26.10.0/24"],
    }),
  );
  expect(
    firstExport
      .json<{ generatedNsgs: ManagedNsg[] }>()
      .generatedNsgs.find((n) => n.zoneId === added.id)?.outbound,
  ).toContainEqual(expect.objectContaining({ name: "nsgfw-denyall-out" }));
  expect((await exportVersion(0)).body).toBe(initialExport);
  const pinned = await historical(1);
  expect(pinned.subnets?.find((s) => s.id === blue)?.prefixes).toEqual([
    "10.26.10.0/24",
  ]);
  expect((await historical(0)).subnets?.some((s) => s.id === blue)).toBe(false);
  blueSubnet.prefixes = ["10.26.11.0/24"];
  const gateway = observed.subnets.find((s) => s.id === green);
  if (!gateway) throw new Error("Missing gateway subnet");
  gateway.applicationGatewayV2 = true;
  await observe();
  const second = await send(
    payload(
      green,
      (await propose(green)).json<ZoneProposal>(),
      "Next zone",
      false,
    ),
  );
  expect(second.statusCode).toBe(200);
  expect(second.json<RuleWorkspace>().rules).toHaveLength(1);
  expect((await publish(await ready())).statusCode).toBe(201);
  expect(await historical(1)).toEqual(pinned);
  expect((await exportVersion(1)).body).toBe(firstExport.body);
  expect((await historical(2)).applicationGatewayV2SubnetIds).toContain(green);
  const gatewayNsg = (await exportVersion(2))
    .json<{ generatedNsgs: ManagedNsg[] }>()
    .generatedNsgs.find((n) =>
      n.managedNsgId.endsWith("edge-Spoke-green-eastus"),
    );
  expect(gatewayNsg).toBeDefined();
  expect(gatewayNsg?.outbound.map((rule) => rule.name)).not.toContain(
    "nsgfw-denyall-out",
  );
  expect(
    (await historical(2)).subnets?.find((s) => s.id === blue)?.prefixes,
  ).toEqual(["10.26.10.0/24"]);
  expect(
    (await historical(2)).vnets?.filter((v) => v.id === onboardingVnetId),
  ).toHaveLength(1);
}, 30000);

it("uses the base Version's existing subnet and DNS facts, validates naming collisions, and leaves a discarded onboarding private", async () => {
  const owner = await session("historical"),
    observed = onboardingFixture(),
    subnet = observed.subnets[0],
    vnet = observed.vnets[0];
  if (!subnet || !vnet || !observed.naming) throw new Error("Missing fixture");
  await db
    .updateTable("environment")
    .set({
      nsg_pattern: "{region}-{vnetResourceGroup}-{vnet}-{subnet}",
      resource_group_pattern: "{subscriptionName}-{region}",
    })
    .where("id", "=", envId)
    .execute();
  const destinationGroup =
    vnet.id.split("/").slice(0, 4).join("/") + "/Development-eastus";
  const occupied =
    destinationGroup +
    "/providers/Microsoft.Network/networkSecurityGroups/eastus-networks-spoke-blue";
  observed.naming.resourceGroups.push(destinationGroup);
  observed.naming.nsgIds.push(occupied);
  await saveNetworkRead(db, envId, 1, observed);
  await db
    .updateTable("legacy_version_translation")
    .set({
      inventory: JSON.stringify({
        ...inventory,
        subnets: [
          ...inventory.subnets,
          { ...subnet, prefixes: ["10.44.0.0/24"] },
        ],
        vnets: [...inventory.vnets, { ...vnet, dnsServers: [] }],
      }),
    })
    .where("version", "=", 0)
    .execute();
  const req = { environmentId: envId, subnetId: subnet.id };
  const proposal = (
    await app.inject({
      url: "/api/zones/onboarding?" + new URLSearchParams(req).toString(),
      cookies: owner,
    })
  ).json<ZoneProposal>();
  expect(proposal).toMatchObject({
    nsgName: "eastus-Networks-Spoke-blue",
    needsNsgName: true,
    dnsServers: [],
    resourceGroup: "Development-eastus",
  });
  const input = {
    ...req,
    token: proposal.token,
    proposalKey: proposal.proposalKey,
    name: "New",
    includeDns: true,
    egressPosture: "strict",
  };
  subnet.applicationGatewayV2 = true;
  await saveNetworkRead(db, envId, 1, observed);
  const conflictingGateway = await app.inject({
    url: "/api/zones/onboarding?" + new URLSearchParams(req).toString(),
    cookies: owner,
  });
  expect(conflictingGateway.json()).toEqual({ reason: "candidateUnavailable" });
  delete subnet.applicationGatewayV2;
  await saveNetworkRead(db, envId, 1, observed);
  const submit = (data: typeof input & { nsgName?: string }) =>
    app.inject({
      url: "/api/zones/onboarding",
      method: "POST",
      cookies: owner,
      headers: { origin },
      payload: data,
    });
  expect((await submit(input)).json()).toEqual({ reason: "invalidNsgName" });
  const result = await submit({ ...input, nsgName: "explicit-name" });
  expect(result.statusCode).toBe(200);
  const draft = result.json<RuleWorkspace>();
  expect(draft.zones.at(-1)).toMatchObject({
    managedNsgId:
      destinationGroup +
      "/providers/Microsoft.Network/networkSecurityGroups/explicit-name",
    prefixes: ["10.44.0.0/24"],
  });
  expect(draft.rules).toHaveLength(0);
  if (!draft.changeSet) throw new Error("Missing onboarding Change set");
  const active = draft.changeSet;
  // A schema-009 worker cannot remove the queued request by saving an incomplete Preview.
  const legacyArtifact = {
    set_id: active.id,
    revision: active.revision,
    result: "{}",
    summary: "{}",
  };
  await expect(
    db
      .$extendTables<{ change_set_preview: typeof legacyArtifact }>()
      .insertInto("change_set_preview")
      .values(legacyArtifact)
      .execute(),
  ).rejects.toThrow("Preview worker skipped Zone operations");
  const skipped = {
    number: 1,
    set_id: active.id,
    revision: active.revision,
    edit_token: draft.token,
    actor_name: "Previous replica",
    engine_version: "1.0.0",
    description: "Skipped operation",
    ticket: "",
  };
  await expect(
    db.transaction().execute(async (trx) => {
      await trx.insertInto("rule_base_version").values({ number: 1 }).execute();
      await trx
        .$extendTables<{ version_commit: typeof skipped }>()
        .insertInto("version_commit")
        .values(skipped)
        .execute();
    }),
  ).rejects.toThrow("Version omitted an onboarded Zone");
  expect(
    (
      await db
        .selectFrom("zone_operation")
        .select("pins")
        .executeTakeFirstOrThrow()
    ).pins,
  ).toEqual({});
  expect(
    (
      await app.inject({
        url: "/api/change-sets/current",
        method: "DELETE",
        headers: { origin },
        cookies: owner,
        payload: { token: draft.token },
      })
    ).statusCode,
  ).toBe(204);
  expect(
    (
      await app.inject({ url: "/api/rule-base", cookies: owner })
    ).json<RuleWorkspace>().zones,
  ).toEqual([zone]);
  expect(
    await db
      .selectFrom("deployed_state")
      .select("resource_id")
      .where("resource_id", "=", subnet.id)
      .execute(),
  ).toEqual([]);
});
it("publishes one Version across two replicas, preserves a stale private draft and reconstructs historical data", async () => {
  const owner = await session("alpha"),
    other = await session("beta"),
    guest = await session("guest", false);
  const first = await edit(owner, "r-a", "First policy", "create"),
    second = await edit(other, "r-b", "Other policy", "create");
  expect((await app.inject({ url: "/api/versions" })).statusCode).toBe(401);
  expect((await post(app, guest, first)).statusCode).toBe(403);
  expect(
    (await post(app, owner, first, "https://different.example.test"))
      .statusCode,
  ).toBe(403);
  expect(
    (await post(app, owner, { ...first, description: "   " })).statusCode,
  ).toBe(400);
  expect((await post(app, owner, first)).json()).toEqual({
    reason: "approvalRequired",
  });
  expect(
    (
      await app.inject({
        url: "/api/instance/approval",
        method: "PUT",
        headers: { origin },
        cookies: owner,
        payload: { level: "none" },
      })
    ).statusCode,
  ).toBe(204);
  expect((await post(app, other, first)).statusCode).toBe(404);
  const pair = await Promise.all([
    post(app, owner, first),
    post(replica, owner, first),
  ]);
  expect(pair.map((r) => r.statusCode).sort()).toEqual([200, 201]);
  expect(pair.map((r) => r.json<unknown>())).toEqual([
    { number: 1 },
    { number: 1 },
  ]);
  expect(
    (await post(app, owner, { ...first, ticket: "changed" })).statusCode,
  ).toBe(409);
  expect((await post(app, other, second)).json()).toEqual({
    reason: "rebaseRequired",
  });
  expect(
    (
      await app.inject({ url: "/api/rule-base", cookies: other })
    ).json<RuleWorkspace>().changeSet?.id,
  ).toBe(second.setId);
  expect(
    (
      await app.inject({ url: "/api/rule-base", cookies: owner })
    ).json<RuleWorkspace>().changeSet,
  ).toBeNull();
  const audit = (
    await app.inject({ url: "/api/audit-log?kind=commits", cookies: owner })
  ).json<{ entries: AuditEntry[] }>();
  expect(audit.entries).toMatchObject([
    {
      action: "commit",
      setId: first.setId,
      actor: "Editor alpha",
      actorId: "alpha",
      reason: first.description,
      ticket: first.ticket,
      result: "success",
      scopes: ["environment:" + envId, "vnet:" + zone.vnetId, "zone:edge"],
    },
  ]);
  const edits = (
    await app.inject({
      url: "/api/audit-log?kind=changeSets&scope=zone:edge&q=r-a",
      cookies: owner,
    })
  ).json<{ entries: AuditEntry[] }>();
  expect(edits.entries).toMatchObject([
    { action: "createRule", setId: first.setId },
  ]);
  const third = await edit(owner, "r-a", "Renamed policy", "edit");
  const firstContact =
    pair[0].statusCode === 201 ? "contact-one" : "contact-two";
  const nextApi = firstContact === "contact-one" ? replica : app;
  expect(
    (await post(nextApi, owner, { ...third, ticket: "" })).statusCode,
  ).toBe(201);
  const versions = (
    await app.inject({ url: "/api/versions", cookies: owner })
  ).json<VersionHeader[]>();
  expect(versions.map((v) => v.number)).toEqual([2, 1, 0]);
  expect(versions[0]).toMatchObject({
    actor: "Editor alpha",
    description: "Renamed policy publication",
    engineVersion,
    ticket: "",
    setId: third.setId,
  });
  const captured = await db
    .selectFrom("version_translation")
    .selectAll()
    .where("version", "=", 1)
    .executeTakeFirstOrThrow();
  expect(captured.inventory).toEqual(inventory);
  const compiled = captured.nsgs[0]?.outbound.find(
    (r) => r.origin.kind === "rule" && r.origin.ruleId === "r-a",
  );
  expect(compiled?.name).toMatch(/^nsgfw-/);
  expect(compiled?.priority).toBeGreaterThan(0);
  expect(
    await db
      .selectFrom("legacy_version_translation")
      .select("version")
      .execute(),
  ).toEqual([{ version: 0 }]);
  expect(
    await db
      .selectFrom("rule_operation")
      .select("rule_id")
      .where("set_id", "=", first.setId)
      .execute(),
  ).toEqual([{ rule_id: "r-a" }]);
  const differences = (
    await app.inject({
      url: "/api/versions/compare?from=1&to=2",
      cookies: owner,
    })
  ).json<{
    changes: { kind: string; id: string; before: unknown; after: unknown }[];
  }>();
  expect(
    differences.changes.find((c) => c.kind === "rule" && c.id === "r-a"),
  ).toMatchObject({
    before: { name: "First policy" },
    after: { name: "Renamed policy" },
  });
  expect(differences.changes.some((c) => c.kind === "nsgRule")).toBe(true);
  expect(differences.changes.some((c) => c.kind === "inventory")).toBe(false);
  expect(differences.changes).toContainEqual(
    expect.objectContaining({
      kind: "setting",
      id: "accessContact",
      before: firstContact,
      after: firstContact === "contact-one" ? "contact-two" : "contact-one",
    }),
  );
  expect(
    (
      await app.inject({
        url: "/api/versions/compare?from=1&to=999",
        cookies: owner,
      })
    ).statusCode,
  ).toBe(404);
  expect(
    (
      await app.inject({
        url: "/api/versions/compare?from=2&to=2",
        cookies: owner,
      })
    ).json(),
  ).toEqual({ from: 2, to: 2, changes: [] });
  expect(
    await db
      .selectFrom("rule_base_value")
      .select(["first_version", "end_version"])
      .where("kind", "=", "zone")
      .execute(),
  ).toEqual([{ first_version: 0, end_version: null }]);
  expect(
    await db
      .selectFrom("rule_base_value")
      .select(["first_version", "end_version"])
      .where("kind", "=", "rule")
      .orderBy("first_version")
      .execute(),
  ).toEqual([
    { first_version: 1, end_version: 2 },
    { first_version: 2, end_version: null },
  ]);
}, 30000);

it("inherits Roles across the Scope tree and gates publication on every Affected Zone", async () => {
  const root = await session("bootstrap"),
    id = randomUUID(),
    delegated = await session(id, false),
    editorId = randomUUID(),
    editor = await session(editorId, false);
  const otherId = randomUUID();
  const assign = (
    cookies: Cookies,
    scope: string,
    principalId: string,
    role?: string,
  ) =>
    app.inject({
      method: role ? "PUT" : "DELETE",
      url: "/api/access/assignments",
      headers: { origin },
      cookies,
      payload: { scope, principalId, kind: "user", ...(role && { role }) },
    });
  expect(
    (await assign(root, "environment:" + envId, id, "admin")).statusCode,
  ).toBe(204);
  const tree = (
    await app.inject({ url: "/api/access", cookies: delegated })
  ).json<{
    nodes: { key: string; parent: string | null; manageable: boolean }[];
  }>();
  expect(tree.nodes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ key: "instance", manageable: false }),
      expect.objectContaining({
        key: "environment:" + envId,
        parent: "instance",
        manageable: true,
      }),
      expect.objectContaining({
        key: "subscription:" + subscriptionId,
        parent: "environment:" + envId,
        manageable: true,
      }),
      expect.objectContaining({
        key: "vnet:" + vnetId,
        parent: "subscription:" + subscriptionId,
        manageable: true,
      }),
      expect.objectContaining({
        key: "zone:" + zone.id,
        parent: "vnet:" + vnetId,
        manageable: true,
      }),
    ]),
  );
  expect(
    (await assign(delegated, "instance", editorId, "admin")).statusCode,
  ).toBe(403);
  expect(
    (await assign(delegated, "zone:" + zone.id, editorId, "editor")).statusCode,
  ).toBe(204);
  expect(
    (
      await app.inject({
        method: "PUT",
        url: "/api/instance/approval",
        headers: { origin },
        cookies: delegated,
        payload: { level: "none" },
      })
    ).statusCode,
  ).toBe(403);
  await app.inject({
    method: "PUT",
    url: "/api/instance/approval",
    headers: { origin },
    cookies: root,
    payload: { level: "none" },
  });
  const otherZone = {
    ...zone,
    id: otherId,
    name: "Second",
    subnetId: "subnet-b",
    managedNsgId: "nsg-b",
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
  const draft = await edit(editor, "scope-test", "Across both Zones", "create");
  expect((await post(app, editor, draft)).json()).toEqual({
    reason: "editorRequired",
    scopes: ["zone:" + otherId],
  });
  expect(
    (
      await assign(
        delegated,
        "subscription:" + subscriptionId,
        editorId,
        "approver",
      )
    ).statusCode,
  ).toBe(204);
  expect((await post(replica, editor, draft)).statusCode).toBe(201);
  const exportHead = () =>
    app.inject({ url: "/api/versions/1/export", cookies: editor });
  expect((await exportHead()).statusCode).toBe(403);
  expect((await assign(root, "instance", editorId, "viewer")).statusCode).toBe(
    204,
  );
  expect((await exportHead()).statusCode).toBe(200);
  const workspace = (
    await app.inject({ url: "/api/rule-base", cookies: editor })
  ).json<RuleWorkspace>();
  const response = await app.inject({
    method: "PUT",
    url: "/api/objects/services/unused",
    cookies: editor,
    headers: { origin },
    payload: {
      token: workspace.token,
      verb: "create",
      object: {
        id: "unused",
        kind: "service",
        name: "Unused",
        protocol: "tcp",
        ports: { from: 443, to: 443 },
      },
    },
  });
  expect(response.statusCode).toBe(200);
  const next = response.json<RuleWorkspace>();
  if (!next.changeSet) throw new Error("Missing Object draft");
  const unused = {
    token: next.token,
    setId: next.changeSet.id,
    revision: next.changeSet.revision,
    description: "Unused service",
  };
  await expect
    .poll(
      async () =>
        (
          await app.inject({
            url: "/api/change-sets/current/preview",
            cookies: editor,
          })
        ).json<{ missingEditorScopes?: string[] }>().missingEditorScopes,
      { timeout: 10000 },
    )
    .toEqual(["instance"]);
  expect((await post(replica, editor, unused)).json()).toEqual({
    reason: "editorRequired",
    scopes: ["instance"],
  });
  expect((await assign(root, "instance", editorId, "editor")).statusCode).toBe(
    204,
  );
  expect((await post(replica, editor, unused)).statusCode).toBe(201);
  expect((await assign(root, "environment:" + envId, id)).statusCode).toBe(204);
  expect(
    (await assign(delegated, "zone:" + zone.id, editorId, "admin")).statusCode,
  ).toBe(403);
}, 30000);

it("applies the same inherited VNet grant in Preview and Commit for a new Zone", async () => {
  const admin = await session("bootstrap");
  const editorId = randomUUID();
  const editor = await session(editorId, false);
  const observed = onboardingFixture();
  await db
    .updateTable("environment")
    .set({ resource_group_pattern: "{vnetResourceGroup}" })
    .where("id", "=", envId)
    .execute();
  await db
    .insertInto("environment_member")
    .values({
      environment_id: envId,
      resource: onboardingVnetId.split("/").slice(0, 3).join("/"),
    })
    .execute();
  await saveNetworkRead(db, envId, 1, observed);
  const put = (url: string, payload: Record<string, unknown>) =>
    app.inject({
      method: "PUT",
      url,
      headers: { origin },
      cookies: admin,
      payload,
    });
  const setGrant = (scope: string, role: string) =>
    put("/api/access/assignments", {
      scope,
      role,
      principalId: editorId,
      kind: "user",
    });
  expect(
    (await put("/api/instance/approval", { level: "none" })).statusCode,
  ).toBe(204);
  const vnetScope = "vnet:" + onboardingVnetId;
  expect((await setGrant(vnetScope, "editor")).statusCode).toBe(204);
  const target = {
    environmentId: envId,
    subnetId: onboardingVnetId + "/subnets/blue",
  };
  const proposal = await app.inject({
    url: "/api/zones/onboarding?" + new URLSearchParams(target).toString(),
    cookies: editor,
  });
  expect(proposal.statusCode).toBe(200);
  const { token, proposalKey } = proposal.json<ZoneProposal>();
  const onboard = await app.inject({
    method: "POST",
    url: "/api/zones/onboarding",
    headers: { origin },
    cookies: editor,
    payload: {
      ...target,
      token,
      proposalKey,
      name: "Scoped Zone",
      includeDns: false,
      egressPosture: "strict",
    },
  });
  expect(onboard.statusCode).toBe(200);
  const current = async () =>
    (
      await replica.inject({
        url: "/api/change-sets/current/preview",
        cookies: editor,
      })
    ).json<
      CommitRequest & {
        summary: { status: string } | null;
        missingEditorScopes?: string[];
      }
    >();
  await expect
    .poll(async () => (await current()).summary?.status, { timeout: 10000 })
    .toBe("ready");
  const preview = await current();
  expect(preview.missingEditorScopes).toEqual([]);
  const request = {
    setId: preview.setId,
    token: preview.token,
    revision: preview.revision,
    description: "Scoped onboarding",
  };
  const pendingZone = onboard
    .json<RuleWorkspace>()
    .zones.find((z) => z.subnetId === target.subnetId);
  if (!pendingZone) throw new Error("Expected the staged Zone");
  expect((await setGrant("zone:" + zone.id, "editor")).statusCode).toBe(204);
  expect((await setGrant(vnetScope, "viewer")).statusCode).toBe(204);
  const missing = ["zone:" + pendingZone.id];
  expect((await current()).missingEditorScopes).toEqual(missing);
  expect((await post(app, editor, request)).json()).toEqual({
    reason: "editorRequired",
    scopes: missing,
  });
  expect((await setGrant(vnetScope, "editor")).statusCode).toBe(204);
  expect((await post(app, editor, request)).statusCode).toBe(201);

  const history = "/api/versions/1/revert";
  expect(
    (await replica.inject({ url: history, cookies: editor })).statusCode,
  ).toBe(200);
  const prepare = () =>
    replica.inject({
      method: "POST",
      url: history,
      headers: { origin },
      cookies: editor,
      payload: { head: 1, zoneIds: [pendingZone.id] },
    });
  expect((await setGrant(vnetScope, "viewer")).statusCode).toBe(204);
  expect((await setGrant("zone:" + zone.id, "viewer")).statusCode).toBe(204);
  for (const method of ["GET", "HEAD"] as const)
    expect(
      (await app.inject({ method, url: history, cookies: editor })).statusCode,
    ).toBe(403);
  expect((await prepare()).statusCode).toBe(403);
  const actor = {
    id: editorId,
    name: "Editor",
    sessionHash: createHash("sha256")
      .update(editor["__Host-nsgfw-session"])
      .digest("base64url"),
  };
  // The session may lose its grant after the HTTP hook authenticated it.
  expect(
    (
      await historyDraft(db, tenantId, actor, 1, "revert", {
        head: 1,
        zoneIds: [pendingZone.id],
      })
    ).status,
  ).toBe(403);
  expect((await workspace(editor)).changeSet).toBeNull();
  expect((await setGrant(vnetScope, "editor")).statusCode).toBe(204);
  expect((await prepare()).statusCode).toBe(201);
}, 20000);

it("gives one winner to two authors publishing on the same head", async () => {
  const left = await session("left"),
    right = await session("right");
  await app.inject({
    url: "/api/instance/approval",
    method: "PUT",
    headers: { origin },
    cookies: left,
    payload: { level: "none" },
  });
  const [a, b] = await Promise.all([
    edit(left, "left", "Left", "create"),
    edit(right, "right", "Right", "create"),
  ]);
  const outcomes = await Promise.all([
    post(app, left, a),
    post(replica, right, b),
  ]);
  expect(outcomes.map((r) => r.statusCode).sort()).toEqual([201, 409]);
  expect(outcomes.map((r) => r.json<unknown>())).toContainEqual({
    reason: "rebaseRequired",
  });
  const history = (
    await app.inject({ url: "/api/versions", cookies: left })
  ).json<VersionHeader[]>();
  expect(history.map((r) => r.number)).toEqual([1, 0]);
}, 20000);

it("keeps the reviewed artifact and requests a fresh Preview if the Deployed state changes before Commit", async () => {
  const owner = await session("recheck");
  await app.inject({
    url: "/api/instance/approval",
    method: "PUT",
    headers: { origin },
    cookies: owner,
    payload: { level: "none" },
  });
  const first = await edit(owner, "fresh", "Fresh", "create");
  await db.deleteFrom("deployed_state").where("kind", "=", "subnet").execute();
  expect((await post(app, owner, first)).json<unknown>()).toEqual({
    reason: "previewChanged",
  });
  await expect
    .poll(
      async () =>
        (
          await replica.inject({
            url: "/api/change-sets/current/preview",
            cookies: owner,
          })
        ).json<{ summary: { reason: string } | null }>().summary?.reason,
      { timeout: 10000 },
    )
    .toBe("missingDeployedState");
  const current = (
    await app.inject({
      url: "/api/change-sets/current/preview",
      cookies: owner,
    })
  ).json<{ revision: number; editCount: number; token: string }>();
  expect(current).toMatchObject({ revision: first.revision + 1, editCount: 1 });
  expect(current.token).not.toBe(first.token);
  const stored = (
    await app.inject({
      url:
        "/api/change-sets/" +
        first.setId +
        "/previews/" +
        String(first.revision),
      cookies: owner,
    })
  ).json<{ artifact: { status: string } }>();
  expect(stored.artifact.status).toBe("ready");
  const versions = (
    await app.inject({ url: "/api/versions", cookies: owner })
  ).json<VersionHeader[]>();
  expect(versions.map((v) => v.number)).toEqual([0]);
}, 20000);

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
async function tableAction(
  cookies: Cookies,
  verb: string,
  id: string,
  target?: string,
) {
  const result = await app.inject({
    url: "/api/rules/actions",
    method: "POST",
    cookies,
    headers: { origin },
    payload: {
      token: (await workspace(cookies)).token,
      verb,
      ids: [id],
      ...(target && { target, side: "after" }),
    },
  });
  expect(result.statusCode, result.body).toBe(200);
}
function previousPublisher(number: number, request: CommitRequest) {
  return {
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
const publishHistory = async (owner: Cookies, description: string) => {
  await readyPreview(owner);
  const { changeSet, token } = await workspace(owner);
  if (!changeSet) throw new Error("Missing draft");
  expect(
    (
      await post(app, owner, {
        setId: changeSet.id,
        revision: changeSet.revision,
        token,
        description,
      })
    ).statusCode,
  ).toBe(201);
};

it("reverts only the chosen Commit and restores desired contents against the latest adopted inventory", async () => {
  const owner = await session("history"),
    other = await session("private");
  const adopted = { ...inventory, outsideZonePrefixes: ["10.60.0.0/16"] };
  const snapshot = createTranslationSnapshot(base, adopted);
  await db.insertInto("rule_base_version").values({ number: 1 }).execute();
  await db
    .insertInto("legacy_version_translation")
    .values({
      version: 1,
      inventory: JSON.stringify(adopted),
      internal_address_space: JSON.stringify(["10.0.0.0/8"]),
      nsgs: JSON.stringify(snapshot.nsgs),
      usage: JSON.stringify(snapshot.usage),
    })
    .execute();
  await app.inject({
    url: "/api/instance/approval",
    method: "PUT",
    cookies: owner,
    headers: { origin },
    payload: { level: "none" },
  });
  const generate = (
    action: string,
    version: number,
    head: number,
    zoneIds: string[] = [],
  ) =>
    app.inject({
      url: `/api/versions/${String(version)}/${action}`,
      method: "POST",
      cookies: owner,
      headers: { origin },
      payload: { head, zoneIds },
    });
  await edit(owner, "rule-a", "First", "create");
  const object = {
    kind: "service",
    id: "icmp",
    name: "ICMP",
    protocol: "icmp",
  };
  expect(
    (
      await app.inject({
        url: "/api/objects/services/icmp",
        method: "PUT",
        cookies: owner,
        headers: { origin },
        payload: {
          verb: "create",
          token: (await workspace(owner)).token,
          object,
        },
      })
    ).statusCode,
  ).toBe(200);
  await publishHistory(owner, "Rule and service");
  expect(
    (await post(app, owner, await edit(owner, "rule-b", "Later", "create")))
      .statusCode,
  ).toBe(201);
  expect((await generate("revert", 2, 2)).json()).toEqual({
    reason: "headChanged",
  });
  expect((await generate("revert", 2, 3, ["spurious"])).statusCode).toBe(409);
  expect((await generate("revert", 2, 3)).statusCode).toBe(201);
  expect((await generate("restore", 0, 3)).json()).toEqual({
    reason: "activeDraft",
  });
  const draft = await workspace(owner);
  const scoped = (
    await app.inject({
      url: "/api/audit-log?scope=zone:edge&kind=changeSets",
      cookies: owner,
    })
  ).json<{ entries: AuditEntry[] }>().entries;
  expect(scoped.filter((e) => e.action === "revertCommit")).toMatchObject([
    {
      setId: draft.changeSet?.id,
      subject: "V2 on V3",
      reason: "Selected Zone IDs []",
      scopes: ["environment:" + envId, "vnet:" + zone.vnetId, "zone:edge"],
    },
  ]);
  expect(draft.changeSet?.baseVersion).toBe(3);
  expect(draft.rules.map((r) => r.id)).toEqual(["rule-b"]);
  expect(draft.objects).not.toContainEqual(object);
  expect((await workspace(other)).rules.map((r) => r.id)).toEqual([
    "rule-a",
    "rule-b",
  ]);
  await publishHistory(owner, "Revert V2");
  expect((await generate("restore", 0, 4)).statusCode).toBe(201);
  expect((await workspace(owner)).rules).toEqual([]);
  await publishHistory(owner, "Restore V0");
  const stored = await db
    .selectFrom("version_translation")
    .select(["inventory", "internal_address_space"])
    .where("version", "=", 5)
    .executeTakeFirstOrThrow();
  expect(stored.inventory).toEqual(adopted);
  expect(stored.internal_address_space).toEqual(base.internalAddressSpace);
  expect((await generate("revert", 5, 5)).statusCode).toBe(201);
  await publishHistory(owner, "Undo Restore");
  expect(
    (
      await db
        .selectFrom("version_translation")
        .select("internal_address_space")
        .where("version", "=", 6)
        .executeTakeFirstOrThrow()
    ).internal_address_space,
  ).toEqual(["10.0.0.0/8"]);
}, 30000);

it.each(["delete", "disable"])(
  "checks enabled Allow expiry on history preparation and again at publication after %s",
  async (verb) => {
    const owner = await session("expiry-history");
    await allowCommit(owner);
    const yesterday = new Date(Date.now() - 86400000);
    const rule: Rule = {
      id: "temporary",
      name: "Temporary Allow",
      action: "allow",
      enabled: true,
      expiryDate: yesterday.toISOString().slice(0, 10),
      source: [zone.id],
      destination: [anyAddress.id],
      service: [anyService.id],
      owner: { kind: "group", id: "net" },
      comment: "",
      ticketReference: "",
    };
    // Genesis was committed while the temporary Allow was still eligible.
    await db
      .insertInto("rule_base_value")
      .values([
        {
          kind: "rule",
          id: rule.id,
          value: JSON.stringify(rule),
          first_version: 0,
          end_version: null,
        },
        {
          kind: "placement",
          id: rule.id,
          value: '{"position":0}',
          first_version: 0,
          end_version: null,
        },
      ])
      .execute();
    const snapshot = createTranslationSnapshot(
      { ...base, rules: [rule] },
      inventory,
    );
    await db
      .updateTable("legacy_version_translation")
      .set({
        nsgs: JSON.stringify(snapshot.nsgs),
        usage: JSON.stringify(snapshot.usage),
      })
      .where("version", "=", 0)
      .execute();
    await tableAction(owner, verb, rule.id);
    await publishHistory(owner, "Close temporary access");
    const prepare = (path: string) =>
      app.inject({
        url: "/api/versions/" + path,
        method: "POST",
        headers: { origin },
        cookies: owner,
        payload: { head: 1, zoneIds: [] },
      });
    for (const path of ["0/restore", "1/revert"]) {
      const result = await prepare(path);
      expect(result.statusCode).toBe(422);
      expect(result.json()).toEqual({ reason: "pastExpiry", id: rule.id });
      expect((await workspace(owner)).changeSet).toBeNull();
    }
    // Prepare on the last eligible UTC day, then run the real Commit worker today.
    try {
      vi.setSystemTime(yesterday);
      expect((await prepare("1/revert")).statusCode).toBe(201);
    } finally {
      vi.useRealTimers();
    }
    await readyPreview(owner);
    const draft = await workspace(owner);
    expect(draft.rules).toContainEqual(rule);
    if (!draft.changeSet) throw new Error("Missing history draft");
    const request = {
      setId: draft.changeSet.id,
      revision: draft.changeSet.revision,
      token: draft.token,
      description: "Re-enable access",
    };
    const legacy = previousPublisher(2, request);
    await expect(
      db.transaction().execute(async (trx) => {
        await trx
          .insertInto("rule_base_version")
          .values({ number: 2 })
          .execute();
        await trx
          .$extendTables<{ version_commit: typeof legacy }>()
          .insertInto("version_commit")
          .values(legacy)
          .execute();
        await trx
          .updateTable("rule_base_value")
          .set({ end_version: 2 })
          .where("kind", "=", "rule")
          .where("id", "=", rule.id)
          .where("end_version", "is", null)
          .execute();
        await trx
          .insertInto("rule_base_value")
          .values({
            kind: "rule",
            id: rule.id,
            value: JSON.stringify(rule),
            first_version: 2,
            end_version: null,
          })
          .execute();
      }),
    ).rejects.toThrow("Version contains an expired enabled Rule");
    const result = await post(replica, owner, request);
    expect(result.statusCode, result.body).toBe(422);
    expect(result.json()).toEqual({ reason: "pastExpiry", id: rule.id });
    expect((await workspace(owner)).token).toBe(draft.token);
    expect(
      (await app.inject({ url: "/api/versions/2/export", cookies: owner }))
        .statusCode,
    ).toBe(404);
    await tableAction(owner, "disable", rule.id);
    await publishHistory(owner, "Keep the historical Rule disabled");
  },
  30000,
);

it("keeps independent later placements when the selected crossing has already been undone", async () => {
  const owner = await session("crossings");
  await allowCommit(owner);
  for (const id of ["a", "b", "c"])
    await edit(owner, id, id, "create", {}, false);
  await publishHistory(owner, "ABC");
  await tableAction(owner, "move", "b", "c");
  await edit(owner, "a", "Selected rename", "edit", {}, false);
  await publishHistory(owner, "ACB and rename A");
  await tableAction(owner, "move", "c", "b");
  await publishHistory(owner, "ABC again");
  await tableAction(owner, "move", "a", "b");
  await publishHistory(owner, "BAC");
  expect((await workspace(owner)).rules.map((r) => r.id)).toEqual([
    "b",
    "a",
    "c",
  ]);
  const result = await app.inject({
    url: "/api/versions/2/revert",
    method: "POST",
    headers: { origin },
    cookies: owner,
    payload: { head: 4, zoneIds: [] },
  });
  expect(result.statusCode).toBe(201);
  expect((await workspace(owner)).rules.map((r) => r.name)).toEqual([
    "b",
    "a",
    "c",
  ]);
  await publishHistory(owner, "Revert selected rename, preserve BAC");
  const changes = (
    await app.inject({
      url: "/api/versions/compare?from=4&to=5",
      cookies: owner,
    })
  ).json<{ changes: unknown[] }>();
  expect(changes.changes).not.toContainEqual(
    expect.objectContaining({ kind: "placement" }),
  );
  expect(changes.changes).toContainEqual(
    expect.objectContaining({ kind: "rule", id: "a", change: "changed" }),
  );
}, 30000);

it("requires a separate Zone choice and keeps the Retired NSG associated through Preview and Commit", async () => {
  const owner = await session("zone-history");
  // This older removal predates retained operations. Restore can still read
  // its desired state, while the subnet's adopted prefix has moved on.
  await db.insertInto("rule_base_version").values({ number: 1 }).execute();
  await db
    .updateTable("rule_base_value")
    .set({ end_version: 1 })
    .where("kind", "=", "zone")
    .execute();
  const adopted = {
    ...inventory,
    subnets: [
      {
        ...inventory.subnets[0],
        id: zone.subnetId,
        vnetId: zone.vnetId,
        prefixes: ["10.0.2.0/24"],
      },
    ],
  };
  await db
    .insertInto("legacy_version_translation")
    .values({
      version: 1,
      inventory: JSON.stringify(adopted),
      nsgs: "[]",
      usage: "[]",
    })
    .execute();
  await app.inject({
    url: "/api/instance/approval",
    method: "PUT",
    cookies: owner,
    headers: { origin },
    payload: { level: "none" },
  });
  const history = (path: string, head: number, zoneIds: string[]) =>
    app.inject({
      url: "/api/versions/" + path,
      method: "POST",
      headers: { origin },
      cookies: owner,
      payload: { head, zoneIds },
    });
  expect(
    (
      await app.inject({ url: "/api/versions/0/restore", cookies: owner })
    ).json(),
  ).toMatchObject({ head: 1, zones: [{ id: zone.id, verb: "create" }] });
  expect((await history("0/restore", 1, [])).json()).toEqual({
    reason: "noChanges",
  });
  const deployedSubnet = versionWriteState(
    createTranslationSnapshot(base, inventory),
  ).subnets[0];
  if (!deployedSubnet) throw new Error("Missing fixture subnet");
  const associate = (nsgId: string) =>
    db
      .updateTable("deployed_state")
      .set({ value: JSON.stringify({ ...deployedSubnet, nsgId }) })
      .where("kind", "=", "subnet")
      .where("resource_id", "=", zone.subnetId)
      .execute();
  await associate("foreign-nsg");
  const chosen = await history("0/restore", 1, [zone.id]);
  expect(chosen.statusCode).toBe(201);
  const { setId: restoreId } = chosen.json<{ setId: string }>();
  const scopedAudit = async () =>
    (
      await app.inject({
        url: "/api/audit-log?scope=zone:" + zone.id,
        cookies: owner,
      })
    ).json<{ entries: AuditEntry[] }>().entries;
  expect(
    (await scopedAudit()).filter((e) => e.action === "restoreVersion"),
  ).toMatchObject([
    {
      setId: restoreId,
      actorId: "zone-history",
      actor: "Editor zone-history",
      subject: "V0 on V1",
      reason: 'Selected Zone IDs ["edge"]',
      scopes: [
        "environment:" + envId,
        "vnet:" + zone.vnetId,
        "zone:" + zone.id,
      ],
    },
  ]);
  expect((await workspace(owner)).zones).toMatchObject([
    { id: zone.id, prefixes: ["10.0.2.0/24"] },
  ]);
  await expect
    .poll(
      async () =>
        (
          await app.inject({
            url: "/api/change-sets/current/preview",
            cookies: owner,
          })
        ).json<{ summary: { reason: string } | null }>().summary?.reason,
      { timeout: 10000 },
    )
    .toBe("handoverRequired");
  await associate(zone.managedNsgId);
  await edit(owner, "restored-rule", "Restored Rule", "create");
  await publishHistory(owner, "Onboard the historical Zone");
  const download = async (v: number) => {
    const response = await app.inject({
      url: "/api/versions/" + String(v) + "/export",
      cookies: owner,
    });
    expect(response.statusCode).toBe(200);
    return response;
  };
  const restored = await download(2);
  expect(restored.json<{ zones: unknown[] }>().zones).toContainEqual(
    expect.objectContaining({ id: zone.id, prefixes: ["10.0.2.0/24"] }),
  );
  expect(
    (await scopedAudit()).filter(
      (e) => e.setId === restoreId && e.action === "commit",
    ),
  ).toMatchObject([
    { reason: "Onboard the historical Zone", result: "success" },
  ]);
  expect(
    (
      await app.inject({ url: "/api/versions/2/revert", cookies: owner })
    ).json(),
  ).toMatchObject({ head: 2, zones: [{ id: zone.id, verb: "delete" }] });
  // An inventory adoption after onboarding changed the actual subnet, while
  // a later Zone rename left the stored desired prefixes at their IPv4 value.
  const pinnedSubnet = {
    id: zone.subnetId,
    vnetId: zone.vnetId,
    prefixes: ["10.0.3.0/24", "fd00:3::/64"],
  };
  const dualStack = { ...adopted, subnets: [pinnedSubnet] };
  const laterZone = { ...zone, prefixes: ["10.0.2.0/24"], name: "New edge" };
  const active = await db
    .selectFrom("version_translation")
    .selectAll()
    .where("version", "=", 2)
    .executeTakeFirstOrThrow();
  await db.transaction().execute(async (trx) => {
    await trx.insertInto("rule_base_version").values({ number: 3 }).execute();
    await trx
      .updateTable("rule_base_value")
      .set({ end_version: 3 })
      .where("kind", "=", "zone")
      .where("end_version", "is", null)
      .execute();
    await trx
      .insertInto("rule_base_value")
      .values({
        kind: "zone",
        id: zone.id,
        value: JSON.stringify(laterZone),
        first_version: 3,
        end_version: null,
      })
      .execute();
    await trx
      .insertInto("legacy_version_translation")
      .values({
        version: 3,
        inventory: JSON.stringify(dualStack),
        nsgs: JSON.stringify(active.nsgs),
        usage: JSON.stringify(active.usage),
      })
      .execute();
  });
  const proposal = await app.inject({
    url: "/api/versions/2/revert",
    cookies: owner,
  });
  expect(proposal.json()).toMatchObject({
    head: 3,
    edits: 1,
    zones: [{ id: zone.id, verb: "delete", conflict: true }],
  });
  expect((await history("2/revert", 3, [zone.id])).json()).toEqual({
    reason: "historyConflict",
    id: zone.id,
  });
  expect((await workspace(owner)).changeSet).toBeNull();
  const ruleOnly = await history("2/revert", 3, []);
  expect(ruleOnly.statusCode).toBe(201);
  const { setId: ruleOnlyId } = ruleOnly.json<{ setId: string }>();
  expect(
    (await scopedAudit()).filter(
      (e) => e.action === "revertCommit" && e.setId === ruleOnlyId,
    ),
  ).toMatchObject([
    {
      actorId: "zone-history",
      subject: "V2 on V3",
      reason: "Selected Zone IDs []",
      scopes: [
        "environment:" + envId,
        "vnet:" + zone.vnetId,
        "zone:" + zone.id,
      ],
    },
  ]);
  expect((await workspace(owner)).zones).toEqual([laterZone]);
  await publishHistory(owner, "Undo Rule only");
  expect((await workspace(owner)).rules).toEqual([]);
  expect((await history("1/restore", 4, [zone.id])).statusCode).toBe(201);
  expect((await workspace(owner)).zones).toEqual([]);
  await expect
    .poll(
      async () =>
        (
          await app.inject({
            url: "/api/change-sets/current/preview",
            cookies: owner,
          })
        ).json<{ summary: { status: string } | null }>().summary?.status,
      { timeout: 10000 },
    )
    .toBe("ready");
  const summary = (
    await app.inject({
      url: "/api/change-sets/current/preview",
      cookies: owner,
    })
  ).json<{
    setId: string;
    revision: number;
    history: { action: string; version: number };
  }>();
  expect(summary.history).toEqual({ action: "restore", version: 1 });
  const review = (
    await app.inject({
      url:
        "/api/change-sets/" +
        summary.setId +
        "/previews/" +
        String(summary.revision),
      cookies: owner,
    })
  ).json<{
    artifact: {
      preview: { associations: unknown[] };
      plan: { writes: { kind: string; resourceId: string }[] };
    };
  }>();
  expect(review.artifact.preview.associations).toEqual([]);
  expect(
    review.artifact.plan.writes.map(({ kind, resourceId }) => ({
      kind,
      resourceId,
    })),
  ).toEqual([{ kind: "updateNsg", resourceId: zone.managedNsgId }]);
  await publishHistory(owner, "Retire the Zone");
  expect((await download(2)).body).toBe(restored.body);
  expect(
    (await scopedAudit()).filter(
      (e) => e.action === "restoreVersion" && e.setId === summary.setId,
    ),
  ).toMatchObject([
    {
      actorId: "zone-history",
      subject: "V1 on V4",
      reason: 'Selected Zone IDs ["edge"]',
      scopes: [
        "environment:" + envId,
        "vnet:" + zone.vnetId,
        "zone:" + zone.id,
      ],
    },
  ]);
  const retired = await db
    .selectFrom("version_translation")
    .selectAll()
    .where("version", "=", 5)
    .executeTakeFirstOrThrow();
  expect(retired.inventory).toEqual(dualStack);
  expect(retired.nsgs).toHaveLength(1);
  const nsg = retired.nsgs[0];
  expect(nsg).toMatchObject({
    managedNsgId: zone.managedNsgId,
    retiredSubnet: pinnedSubnet,
  });
  if (!nsg) throw new Error("Missing Retired NSG");
  expect([...nsg.inbound, ...nsg.outbound].map((r) => r.origin)).toEqual([
    { kind: "system", element: "platformException" },
    { kind: "system", element: "platformException" },
    { kind: "system", element: "denyAll" },
    { kind: "system", element: "denyAll" },
  ]);
  expect(nsg.inbound.map((r) => r.name)).toContain("nsgfw-platform-lb-v6");
  const exported = await download(5);
  expect(exported.json()).toMatchObject({ zones: [], generatedNsgs: [nsg] });
  const retirementDiff = await app.inject({
    url: "/api/versions/compare?from=4&to=5",
    cookies: owner,
  });
  expect(retirementDiff.json<{ changes: unknown[] }>().changes).toContainEqual(
    expect.objectContaining({
      kind: "nsg",
      change: "changed",
      id: zone.managedNsgId,
      after: {
        zoneId: zone.id,
        managedNsgId: zone.managedNsgId,
        retiredSubnet: pinnedSubnet,
      },
    }),
  );

  const unrelated = await edit(
    owner,
    "later-rule",
    "Unrelated Rule",
    "create",
    { source: [anyAddress.id] },
  );
  const queue = db.$extendTables<{
    preview_request: { set_id: string; due_at: Date };
  }>();
  // Schedule a new review of the same operations. Hold the request until
  // the legacy attempt finishes so worker timing cannot decide the test.
  unrelated.revision++;
  await queue.transaction().execute(async (trx) => {
    await trx
      .updateTable("change_set")
      .set({ revision: unrelated.revision })
      .where("id", "=", unrelated.setId)
      .execute();
    await trx
      .updateTable("preview_request")
      .set({ due_at: new Date("2100-01-01") })
      .where("set_id", "=", unrelated.setId)
      .returning("set_id")
      .executeTakeFirstOrThrow();
  });
  const legacyArtifact = {
    set_id: unrelated.setId,
    revision: unrelated.revision,
    read_zone_operations: true,
    result: "{}",
    summary: "{}",
  };
  await expect(
    db.transaction().execute(async (trx) => {
      // Match the old worker's atomic dequeue + artifact insert.
      await trx
        .$extendTables<{ preview_request: { set_id: string } }>()
        .deleteFrom("preview_request")
        .where("set_id", "=", unrelated.setId)
        .returning("set_id")
        .executeTakeFirstOrThrow();
      await trx
        .$extendTables<{ change_set_preview: typeof legacyArtifact }>()
        .insertInto("change_set_preview")
        .values(legacyArtifact)
        .execute();
    }),
  ).rejects.toThrow("Preview worker skipped Version history");
  expect(
    await queue
      .selectFrom("preview_request")
      .select("set_id")
      .where("set_id", "=", unrelated.setId)
      .executeTakeFirst(),
  ).toEqual({ set_id: unrelated.setId });
  await queue
    .updateTable("preview_request")
    .set({ due_at: new Date() })
    .where("set_id", "=", unrelated.setId)
    .execute();
  await readyPreview(owner);
  const legacyCommit = previousPublisher(6, unrelated);
  for (const kind of ["nsg", "nsgRule"]) {
    await expect(
      db.transaction().execute(async (trx) => {
        await trx
          .insertInto("rule_base_version")
          .values({ number: 6 })
          .execute();
        await trx
          .$extendTables<{ version_commit: typeof legacyCommit }>()
          .insertInto("version_commit")
          .values(legacyCommit)
          .execute();
        await trx
          .$extendTables<{
            version_fact: { kind: string; end_version: number | null };
          }>()
          .updateTable("version_fact")
          .set({ end_version: 6 })
          .where("kind", "=", kind)
          .where("end_version", "is", null)
          .execute();
      }),
    ).rejects.toThrow("Version changed an untouched Retired NSG");
  }
  expect((await post(replica, owner, unrelated)).statusCode).toBe(201);
  const diff = (
    await app.inject({
      url: "/api/versions/compare?from=5&to=6",
      cookies: owner,
    })
  ).json<{ changes: { kind: string }[] }>();
  expect(diff.changes.map((c) => c.kind)).toContain("rule");
  expect(diff.changes.map((c) => c.kind)).not.toContain("nsg");
  expect(
    (
      await app.inject({ url: "/api/versions/6/export", cookies: owner })
    ).json(),
  ).toMatchObject({ generatedNsgs: [nsg] });
  expect((await history("5/revert", 6, [zone.id])).statusCode).toBe(201);
  await publishHistory(owner, "Onboard the Retired NSG again");
  expect((await workspace(owner)).zones).toMatchObject([
    { id: zone.id, prefixes: pinnedSubnet.prefixes },
  ]);
}, 45000);

it("reverts a retained move while preserving a later Rule and detects a subsequent edit to the same Rule", async () => {
  const owner = await session("move-history");
  await app.inject({
    url: "/api/instance/approval",
    method: "PUT",
    cookies: owner,
    headers: { origin },
    payload: { level: "none" },
  });
  for (const [id, name] of [
    ["a", "A"],
    ["b", "B"],
    ["c", "C"],
  ] as const)
    await edit(owner, id, name, "create");
  await publishHistory(owner, "Initial order");
  expect(
    (
      await app.inject({
        url: "/api/rules/actions",
        method: "POST",
        headers: { origin },
        cookies: owner,
        payload: {
          token: (await workspace(owner)).token,
          verb: "move",
          ids: ["c"],
          target: "a",
          side: "before",
        },
      })
    ).statusCode,
  ).toBe(200);
  await publishHistory(owner, "Move C before A");
  expect(
    (await post(app, owner, await edit(owner, "d", "D", "create"))).statusCode,
  ).toBe(201);
  const revert = (version: number, head: number) =>
    app.inject({
      url: "/api/versions/" + String(version) + "/revert",
      method: "POST",
      cookies: owner,
      headers: { origin },
      payload: { head, zoneIds: [] },
    });
  expect((await revert(2, 3)).statusCode).toBe(201);
  expect((await workspace(owner)).rules.map((r) => r.id)).toEqual([
    "a",
    "b",
    "c",
    "d",
  ]);
  await publishHistory(owner, "Undo move");
  expect(
    (await post(app, owner, await edit(owner, "a", "Later rename", "edit")))
      .statusCode,
  ).toBe(201);
  expect((await revert(1, 5)).json()).toEqual({
    reason: "historyConflict",
    id: "a",
  });
  expect((await workspace(owner)).changeSet).toBeNull();
}, 30000);

function deploymentAccess(): EnvironmentAccess {
  return {
    permissions: () =>
      Promise.resolve([
        {
          actions: ["*"],
          notActions: [],
          dataActions: [],
          notDataActions: [],
          conditional: false,
          flowTableCondition: false,
        },
      ]),
    groupInventory: vi.fn(),
    verifySubscription: vi.fn(),
  };
}
async function stageDeploymentZone(
  owner: Cookies,
  environmentId: string,
  subnet: string,
  name: string,
) {
  const params = new URLSearchParams({
    environmentId,
    subnetId: subnet,
  });
  const proposal = (
    await app.inject({
      url: "/api/zones/onboarding?" + params.toString(),
      cookies: owner,
    })
  ).json<ZoneProposal>();
  const workspace = (
    await app.inject({
      url: "/api/zones/onboarding",
      method: "POST",
      headers: { origin },
      cookies: owner,
      payload: {
        environmentId,
        subnetId: subnet,
        token: proposal.token,
        proposalKey: proposal.proposalKey,
        name,
        includeDns: false,
        egressPosture: "strict",
      },
    })
  ).json<RuleWorkspace>();
  const added = workspace.zones.find((z) => z.subnetId === subnet);
  if (!added || !workspace.changeSet)
    throw new Error("Onboarding did not create the Zone.");
  await expect
    .poll(
      async () =>
        (
          await app.inject({
            url: "/api/change-sets/current/preview",
            cookies: owner,
          })
        ).json<{ summary?: { status: string } }>().summary?.status,
      { timeout: 10000 },
    )
    .toBe("ready");
  return {
    added,
    request: {
      revision: workspace.changeSet.revision,
      token: workspace.token,
      setId: workspace.changeSet.id,
      description: "Onboard Zone",
    },
  };
}
it("dispatches the committed Zone, resumes whole-resource writes and confirms Azure readback before advancing", async () => {
  const owner = await session("deployment"),
    guest = await session("guest", false);
  // Start the delivery test at genesis, before any Zone belongs to the Environment.
  await db.deleteFrom("rule_base_value").execute();
  await db.deleteFrom("deployed_state").execute();
  await db.deleteFrom("legacy_version_translation").execute();
  const observed = onboardingFixture(),
    subnet = onboardingVnetId + "/subnets/blue";
  const gatewayConfig =
    onboardingVnetId.slice(0, onboardingVnetId.indexOf("/virtualnetworks/")) +
    "/applicationgateways/edge/gatewayipconfigurations/frontend";
  const observedSubnet = observed.subnets.find((s) => s.id === subnet);
  if (!observedSubnet) throw new Error("Missing observed gateway subnet.");
  observedSubnet.applicationGatewayIPConfigurationIds = [gatewayConfig];

  await db
    .insertInto("environment_member")
    .values({
      environment_id: envId,
      resource: subnet.split("/").slice(0, 3).join("/"),
    })
    .execute();
  await db
    .updateTable("environment")
    .set({
      nsg_pattern: "nsg-{subnet}",
      resource_group_pattern: "{vnetResourceGroup}",
    })
    .where("id", "=", envId)
    .execute();
  await saveNetworkRead(db, envId, 1, observed);
  await app.inject({
    url: "/api/instance/approval",
    method: "PUT",
    headers: { origin },
    cookies: owner,
    payload: { level: "none" },
  });
  const { added, request } = await stageDeploymentZone(
    owner,
    envId,
    subnet,
    "Deployed Zone",
  );
  expect((await post(app, guest, request)).statusCode).toBe(403);
  await db.schema
    .alterTable("audit_entry")
    .renameTo("unavailable_arm_audit")
    .execute();
  try {
    expect((await post(app, owner, request)).statusCode).toBe(500);
    expect(
      await db
        .$extendTables<{ arm_deployment: { version: number } }>()
        .selectFrom("arm_deployment")
        .select("version")
        .execute(),
    ).toEqual([]);
  } finally {
    await db.schema
      .alterTable("unavailable_arm_audit")
      .renameTo("audit_entry")
      .execute();
  }
  expect((await post(app, owner, request)).statusCode).toBe(201);
  expect((await post(replica, owner, request)).statusCode).toBe(200);
  const tables = db.$extendTables<{
    arm_deployment: { version: number; status: string };
    arm_resource_write: {
      id: string;
      operation: string | null;
      status: string;
      error: string | null;
    };
  }>();
  const jobs = () =>
    tables
      .selectFrom("arm_deployment")
      .selectAll()
      .orderBy("version")
      .execute();
  expect(await jobs()).toMatchObject([{ version: 1, status: "queued" }]);
  const fake = deploymentFixture(subnet),
    nsg = added.managedNsgId;
  const gatewaySubnet = fake.resources.get(subnet);
  if (!gatewaySubnet) throw new Error("Missing gateway subnet.");
  gatewaySubnet.properties.applicationGatewayIPConfigurations = [
    { id: gatewayConfig },
  ];
  const access = deploymentAccess();
  const worker = () =>
    armDeploymentJobs(
      db,
      tenantId,
      access,
      deploymentArm(fakeCredential, sharedReadBudget(db), fake.transport),
    );
  const run = () => worker().deploy(tenantId, envId);
  await worker().deploy(randomUUID(), envId);
  expect(fake.reads).toEqual([]);
  const queue = schema + "_arm";
  await migrateJobQueue(address.href, queue);
  const stop = await startInstanceWorker(
    address.href,
    { permissions: async () => {}, deployments: worker() },
    queue,
  );
  try {
    await expect
      .poll(
        async () =>
          (
            await tables
              .selectFrom("arm_resource_write")
              .select("operation")
              .where("operation", "is not", null)
              .execute()
          ).length,
        { timeout: 18000 },
      )
      .toBe(1);
  } finally {
    await stop();
    await root.schema.dropSchema(queue).cascade().execute();
  }
  const instance = await db
    .selectFrom("nsgfw_instance")
    .select("id")
    .executeTakeFirstOrThrow();
  expect(fake.writes).toEqual([nsg]);
  expect(fake.resources.get(nsg)).toMatchObject({
    location: "eastus",
    tags: {
      "nsgfw-managed-by": instance.id,
      "nsgfw-zone": added.id,
      "nsgfw-version": "1",
    },
    properties: {
      flushConnection: false,
    },
  });
  expect(fake.resources.get(nsg)?.properties.securityRules).toContainEqual(
    expect.objectContaining({ name: "nsgfw-denyall-out" }),
  );
  const checkpoint = () =>
    db
      .selectFrom("deployed_state")
      .selectAll()
      .where("resource_id", "=", nsg)
      .executeTakeFirst();
  await run();
  fake.control.completed = true;
  await run();
  expect(fake.reads).toContain("/operations/fixture");
  expect(await checkpoint()).toBeUndefined();
  fake.control.visible = true;
  const liveSubnet = fake.resources.get(subnet);
  if (!liveSubnet) throw new Error("Missing fixture subnet.");
  liveSubnet.properties.networkSecurityGroup = { id: "external-association" };
  await expect
    .poll(
      async () => {
        await Promise.all([run(), run()]);
        return (await jobs())[0]?.status;
      },
      { timeout: 7000 },
    )
    .toBe("failed");
  expect(await checkpoint()).toMatchObject({ kind: "nsg" });
  expect(fake.writes).toEqual([nsg]);
  expect(
    await tables
      .selectFrom("arm_resource_write")
      .select("error")
      .where("status", "=", "failed")
      .execute(),
  ).toEqual([{ error: "Drift" }]);

  delete liveSubnet.properties.networkSecurityGroup;
  const tags = fake.resources.get(nsg)?.tags;
  if (!tags) throw new Error("Missing written NSG tags.");
  tags.owner = "network-team";
  const update = await edit(owner, "deny-zone", "Deny Zone", "create", {
    source: [added.id],
  });
  expect((await post(app, owner, update)).statusCode).toBe(201);
  fake.control.loseResponse = true;
  await expect
    .poll(
      async () => {
        await Promise.all([run(), run()]);
        return (await jobs())[1]?.status;
      },
      { timeout: 10000 },
    )
    .toBe("deployed");
  expect(fake.writes.filter((id) => id === nsg)).toHaveLength(2);
  expect(fake.writes.filter((id) => id === subnet)).toHaveLength(1);
  expect(fake.resources.get(subnet)?.properties).toMatchObject({
    networkSecurityGroup: { id: nsg },
    routeTable: { id: "routing" },
    applicationGatewayIPConfigurations: [{ id: gatewayConfig }],
    privateEndpointNetworkPolicies: "Enabled",
    addressPrefix: "10.26.2.0/24",
  });
  expect(fake.resources.get(nsg)?.tags).toMatchObject({
    owner: "network-team",
    "nsgfw-version": "2",
  });
  expect(await jobs()).toMatchObject([
    { status: "superseded" },
    { status: "deployed" },
  ]);
  await run();
  expect(fake.writes).toHaveLength(3);

  // Publish a successor while the preceding NSG PUT is still in flight.
  const publishRule = async (id: string) => {
    const request = await edit(owner, id, id, "create", { source: [added.id] });
    expect((await post(app, owner, request)).statusCode).toBe(201);
  };
  await db
    .updateTable("environment")
    .set({ flush_connection: true })
    .where("id", "=", envId)
    .execute();
  fake.control.completed = false;
  await publishRule("later-rule");
  await expect
    .poll(async () => {
      await run();
      return fake.writes.length;
    })
    .toBe(4);
  expect(fake.resources.get(nsg)?.properties.flushConnection).toBe(true);
  await publishRule("latest-rule");
  await run();
  expect(fake.resources.get(nsg)?.tags?.["nsgfw-version"]).toBe("3");
  expect((await jobs()).slice(-2)).toMatchObject([
    { status: "running" },
    { status: "queued" },
  ]);
  fake.control.completed = true;
  await expect
    .poll(
      async () => {
        await run();
        return (await jobs()).at(-1)?.status;
      },
      { timeout: 7000 },
    )
    .toBe("deployed");
  expect(fake.resources.get(nsg)?.tags?.["nsgfw-version"]).toBe("4");
  expect(fake.writes).toHaveLength(5);

  // A schema-008 adopted policy has its original rows and no ARM marker checkpoint.
  await db
    .updateTable("deployed_state")
    .set({ arm_state: null })
    .where("resource_id", "=", nsg)
    .execute();
  const adopted = fake.resources.get(nsg);
  if (!adopted) throw new Error("Missing adopted policy.");
  adopted.tags = { owner: "network-team" };
  const originalRules = adopted.properties.securityRules;
  adopted.properties.securityRules = [];
  await publishRule("drifted-rule");
  await run();
  expect((await jobs()).at(-1)?.status).toBe("failed");
  expect(fake.writes).toHaveLength(5);
  adopted.properties.securityRules = originalRules;
  await publishRule("throttled-rule");
  fake.control.retryAfter = 3600;
  await expect
    .poll(async () => {
      await run();
      return fake.control.retryAfter;
    })
    .toBe(0);
  const throttled = await deployments
    .selectFrom("arm_resource_write")
    .select("due_at")
    .where("environment_id", "=", envId)
    .where("version", "=", 6)
    .where("status", "=", "pending")
    .executeTakeFirstOrThrow();
  expect(throttled.due_at.getTime() - Date.now()).toBeGreaterThan(3590000);
  const calls = fake.history.length;
  await run();
  expect(fake.history).toHaveLength(calls);
  const writesBeforeCooldown = fake.writes.length;
  await publishRule("superseding-rule");
  await run();
  expect(fake.writes).toHaveLength(writesBeforeCooldown);
  const budgets = db.$extendTables<{
    arm_write_budget: { cooldown_until: Date | null; available_at: Date };
  }>();
  const cooldown = await budgets
    .selectFrom("arm_write_budget")
    .select("available_at")
    .where("cooldown_until", "is not", null)
    .executeTakeFirstOrThrow();
  expect(cooldown.available_at.getTime() - Date.now()).toBeGreaterThan(3580000);
  await budgets
    .updateTable("arm_write_budget")
    .set({ cooldown_until: new Date(0) })
    .where("cooldown_until", "is not", null)
    .execute();
  await deployments
    .updateTable("arm_resource_write")
    .set({ due_at: new Date(0) })
    .where("environment_id", "=", envId)
    .where("version", "=", 7)
    .execute();
  await expect
    .poll(
      async () => {
        await run();
        return (await jobs()).at(-1)?.status;
      },
      { timeout: 7000 },
    )
    .toBe("deployed");
  expect(fake.resources.get(nsg)?.tags?.["nsgfw-version"]).toBe("7");
  // Retiring a Zone changes its managed NSG in place. The worker must retain
  // the enforced association even though the new Version has no active Zone.
  const retirement = await app.inject({
    url: "/api/versions/0/restore",
    method: "POST",
    headers: { origin },
    cookies: owner,
    payload: { head: 7, zoneIds: [added.id] },
  });
  expect(retirement.statusCode).toBe(201);
  const { setId: retirementId } = retirement.json<{ setId: string }>();
  await publishHistory(owner, "Retire the deployed Zone");
  const beforeRetirement = fake.writes.length;
  const stdout = vi.spyOn(process.stdout, "write");
  try {
    await expect
      .poll(
        async () => {
          await run();
          return (await jobs()).at(-1)?.status;
        },
        { timeout: 7500 },
      )
      .toBe("deployed");
    await run();
    expect(fake.writes.slice(beforeRetirement)).toEqual([nsg]);
    expect(fake.resources.get(subnet)?.properties.networkSecurityGroup).toEqual(
      { id: nsg },
    );
    const retired = await checkpoint();
    expect(retired?.value).toMatchObject({
      managedNsgId: nsg,
      retiredSubnet: { id: subnet },
    });
    const audit = (
      await app.inject({
        url: "/api/audit-log?scope=zone:" + added.id,
        cookies: owner,
      })
    ).json<{ entries: AuditEntry[] }>().entries;
    const outcomes = audit.filter(
      (e) => e.setId === retirementId && e.action === "armResourceWrite",
    );
    expect(outcomes).toMatchObject([
      {
        actorId: "nsgfw",
        reason: "Retire the deployed Zone",
        result: "confirmed",
        scopes: [
          "environment:" + envId,
          "vnet:" + onboardingVnetId,
          "zone:" + added.id,
        ].sort(),
      },
      { actorId: "nsgfw", result: "sending" },
    ]);
    const lines = stdout.mock.calls
      .map((c) => String(c[0]))
      .join("")
      .split("\n")
      .filter((line) => line.startsWith('{"id"'))
      .map((line) => JSON.parse(line) as AuditEntry);
    expect(lines).toEqual(expect.arrayContaining(outcomes));
    expect(
      lines
        .filter((e) => e.action === "armDeployment" && e.setId === retirementId)
        .map((e) => e.result),
    ).toEqual(["running", "deployed"]);
    const failed = audit.find(
      (e) =>
        e.setId === request.setId &&
        e.action === "armResourceWrite" &&
        e.result === "failed",
    );
    expect(failed).toMatchObject({ reason: "Drift", kind: "failed" });
  } finally {
    stdout.mockRestore();
  }
  for (const [index, request] of fake.history.entries()) {
    if (request.method === "PUT")
      expect(fake.history[index - 1]).toEqual({
        id: request.id,
        method: "GET",
      });
  }
}, 45000);

async function onboard(owner: Cookies, name: string, region = "eastus") {
  const id = randomUUID(),
    subscription = randomUUID();
  const observation = JSON.parse(
    JSON.stringify(onboardingFixture()).replaceAll(
      "aaa00000-0000-4000-8000-000000000002",
      subscription,
    ),
  ) as ReturnType<typeof onboardingFixture>;
  for (const item of [...observation.subnets, ...observation.vnets])
    item.region = region;
  const subnet =
    onboardingVnetId.replace(
      "aaa00000-0000-4000-8000-000000000002",
      subscription,
    ) + "/subnets/blue";
  await db
    .insertInto("environment")
    .values({
      id,
      name,
      tenant_id: tenantId,
      scope: JSON.stringify({
        kind: "subscriptions",
        subscriptionIds: [subscription],
      }),
      deployment_mode: "ARM",
      nsg_pattern: "nsg-{subnet}",
      resource_group_pattern: "{vnetResourceGroup}",
      inventory: "verified",
      checked_at: new Date(),
      next_check_at: new Date(),
    })
    .execute();
  await db
    .insertInto("environment_member")
    .values({
      environment_id: id,
      resource: "/subscriptions/" + subscription,
    })
    .execute();
  await saveNetworkRead(db, id, 1, observation);
  const { added, request } = await stageDeploymentZone(owner, id, subnet, name);
  const fake = deploymentFixture(subnet),
    access = deploymentAccess();
  fake.control.visible = true;
  fake.control.completed = true;
  const worker = armDeploymentJobs(
    db,
    tenantId,
    access,
    deploymentArm(fakeCredential, sharedReadBudget(db), fake.transport),
  );
  return {
    id,
    request,
    fake,
    access,
    worker,
    subnet,
    observation,
    subscription,
    nsg: added.managedNsgId,
  };
}
it("dispatches independent Environment jobs for one Commit and isolates a Writer denial", async () => {
  const owner = await session("multi-environment");
  await app.inject({
    url: "/api/instance/approval",
    method: "PUT",
    headers: { origin },
    cookies: owner,
    payload: { level: "none" },
  });
  const first = await onboard(owner, "North"),
    second = await onboard(owner, "South");
  expect((await post(app, owner, second.request)).statusCode).toBe(201);
  expect((await first.worker.due()).map((e) => e.id).sort()).toEqual(
    [first.id, second.id].sort(),
  );
  first.access.permissions = () => Promise.resolve([]);
  await Promise.all([
    first.worker.deploy(tenantId, first.id),
    second.worker.deploy(tenantId, second.id),
  ]);
  await expect
    .poll(
      async () => {
        await second.worker.deploy(tenantId, second.id);
        return second.worker.due();
      },
      { timeout: 7000 },
    )
    .toEqual([]);
  expect(first.fake.reads).toEqual([]);
  expect(second.fake.writes).toHaveLength(2);
  expect(
    await db
      .$extendTables<{
        arm_deployment: { environment_id: string; status: string };
      }>()
      .selectFrom("arm_deployment")
      .select(["environment_id", "status"])
      .execute(),
  ).toEqual(
    expect.arrayContaining([
      { environment_id: first.id, status: "failed" },
      { environment_id: second.id, status: "deployed" },
    ]),
  );
}, 30000);

const deployments = db.$extendTables<{
  arm_deployment: {
    environment_id: string;
    version: number;
    status: string;
    error: string | null;
  };
  arm_resource_write: {
    environment_id: string;
    version: number;
    id: string;
    status: string;
    error: string | null;
    due_at: Date;
    retry_started_at: Date;
  };
}>();
async function armSession() {
  const owner = await session("verification");
  await app.inject({
    url: "/api/instance/approval",
    method: "PUT",
    headers: { origin },
    cookies: owner,
    payload: { level: "none" },
  });
  return owner;
}
const jobFor = (env: string) =>
  deployments
    .selectFrom("arm_deployment")
    .selectAll()
    .where("environment_id", "=", env)
    .orderBy("version", "desc")
    .executeTakeFirstOrThrow();

it("deploys a disjoint Environment while an older monitor times out and fences its resource", async () => {
  const owner = await armSession();
  const north = await onboard(owner, "North");
  expect((await post(app, owner, north.request)).statusCode).toBe(201);
  north.fake.control.completed = false;
  await north.worker.deploy(tenantId, north.id);
  expect(north.fake.writes).toHaveLength(1);
  const south = await onboard(owner, "South");
  expect((await post(app, owner, south.request)).statusCode).toBe(201);
  await expect
    .poll(
      async () => {
        await south.worker.deploy(tenantId, south.id);
        return (await jobFor(south.id)).status;
      },
      { timeout: 7000 },
    )
    .toBe("deployed");
  expect(south.fake.writes).toHaveLength(2);
  await deployments
    .updateTable("arm_resource_write")
    .set({
      retry_started_at: new Date(Date.now() - 31 * 60_000),
      due_at: new Date(0),
    })
    .where("environment_id", "=", north.id)
    .where("status", "=", "inflight")
    .execute();
  await north.worker.deploy(tenantId, north.id);
  const held = await deployments
    .selectFrom("arm_resource_write")
    .selectAll()
    .where("environment_id", "=", north.id)
    .where("status", "=", "uncertain")
    .executeTakeFirstOrThrow();
  expect(held.error).toMatch(/timed out/i);
  await north.worker.deploy(tenantId, north.id);
  const calls = north.fake.history.length;
  await north.worker.deploy(tenantId, north.id);
  expect(north.fake.history).toHaveLength(calls);
  expect(north.fake.writes).toHaveLength(1);
  expect(await jobFor(north.id)).toMatchObject({ status: "failed" });
  expect((await jobFor(north.id)).error).toContain("unresolved");
  north.fake.control.completed = true;
  const third = await onboard(owner, "West");
  expect((await post(app, owner, third.request)).statusCode).toBe(201);
  await expect
    .poll(
      async () => {
        await north.worker.deploy(tenantId, north.id);
        return (await jobFor(north.id)).status;
      },
      { timeout: 7000 },
    )
    .toBe("deployed");
  expect(north.fake.writes).toHaveLength(2);
  expect(north.fake.writes[1]).toBe(north.subnet);
}, 20000);

it.each([
  "ETag",
  "412",
  "prefixes",
  "delegation",
  "final drift",
  "readback recovery",
  "facts recovery",
] as const)(
  "verifies a first managed association with %s",
  async (issue) => {
    const owner = await armSession();
    const { id, request, worker, fake, subnet, observation } = await onboard(
      owner,
      "Verification",
    );
    expect((await post(app, owner, request)).statusCode).toBe(201);
    const live = fake.resources.get(subnet);
    if (!live) throw new Error("Missing fixture subnet.");
    fake.control.loseResponse = true;
    // First reconcile a lost create acknowledgement. Rebuild the worker on each sweep.
    const run = () =>
      armDeploymentJobs(
        db,
        tenantId,
        deploymentAccess(),
        deploymentArm(fakeCredential, sharedReadBudget(db), fake.transport),
      ).deploy(tenantId, id);
    await worker.deploy(tenantId, id);
    const nsg = fake.writes[0];
    if (!nsg) throw new Error("Expected first NSG write.");
    if (issue === "412") fake.control.concurrentRouteChange = true;
    if (issue === "ETag") {
      delete live.etag;
      live.properties.routeTable = { id: "concurrent-route" };
    }
    if (issue === "prefixes") {
      live.properties.addressPrefix = "10.99.0.0/24";
      await saveNetworkRead(db, id, 1, null);
    }
    if (issue === "facts recovery") {
      await saveNetworkRead(db, id, 1, null);
      await expect
        .poll(
          async () => {
            await run();
            return deployments
              .selectFrom("arm_resource_write")
              .select("error")
              .where("environment_id", "=", id)
              .where("id", "=", "subnet:" + subnet.toLowerCase())
              .executeTakeFirst();
          },
          { timeout: 7000 },
        )
        .toEqual({ error: "Current scoped subnet inventory unavailable." });
      expect(fake.writes).toEqual([nsg]);
      await saveNetworkRead(db, id, 1, observation);
    }
    if (issue === "delegation")
      live.properties.delegations = [
        { properties: { serviceName: "Microsoft.Sql/managedInstances" } },
      ];
    if (issue === "final drift" || issue === "readback recovery") {
      await expect
        .poll(
          async () => {
            await run();
            return fake.writes.length;
          },
          { timeout: 7000 },
        )
        .toBe(2);
      const policy = fake.resources.get(nsg);
      if (!policy) throw new Error("Missing fixture policy.");
      if (issue === "final drift") policy.properties.securityRules = [];
      else {
        delete policy.properties.provisioningState;
        await run();
        const checking = await jobFor(id);
        expect(checking.status).toBe("running");
        expect(checking.error).toContain("readback");
        policy.properties.provisioningState = "Succeeded";
      }
    }
    await expect
      .poll(
        async () => {
          await run();
          return (await jobFor(id)).status;
        },
        { timeout: 7000 },
      )
      .toBe(issue.endsWith("recovery") ? "deployed" : "failed");
    if (issue === "final drift" || issue.endsWith("recovery")) {
      expect(fake.writes).toEqual([nsg, subnet]);
      if (issue === "final drift")
        expect((await jobFor(id)).error).toContain("Drift");
    } else {
      expect(fake.writes).toEqual([nsg]);
      expect(
        (
          await deployments
            .selectFrom("arm_resource_write")
            .select("error")
            .where("environment_id", "=", id)
            .where("status", "=", "failed")
            .executeTakeFirstOrThrow()
        ).error,
      ).toContain(issue);
      if (issue === "ETag" || issue === "412")
        expect(live.properties.routeTable).toEqual({ id: "concurrent-route" });
    }
  },
  20000,
);

it("exposes independent writes and atomically retries failed writes through loopback REST", async () => {
  const owner = await armSession();
  const { id, subnet, fake, worker } = await onboard(owner, "Blue");
  const green = subnet.replace("/subnets/blue", "/subnets/green");
  const { added, request } = await stageDeploymentZone(
    owner,
    id,
    green,
    "Green",
  );
  const baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
  const replicaUrl = await replica.listen({ host: "127.0.0.1", port: 0 });
  const detail = "/api/deployments/" + id + "/1";
  const headers = (cookies: Cookies) => ({
    cookie: "__Host-nsgfw-session=" + cookies["__Host-nsgfw-session"],
    origin,
  });
  const get = (cookies = owner) =>
    fetch(baseUrl + detail, { headers: headers(cookies) });
  const retry = (cookies = owner, server = baseUrl) =>
    fetch(server + detail + "/retry", {
      method: "POST",
      headers: headers(cookies),
    });
  expect(
    (
      await fetch(baseUrl + "/api/versions", {
        method: "POST",
        headers: { ...headers(owner), "content-type": "application/json" },
        body: JSON.stringify(request),
      })
    ).status,
  ).toBe(201);
  const blue = fake.resources.get(subnet);
  if (!blue) throw new Error("Missing subnet");
  fake.resources.set(green, {
    ...blue,
    id: green,
    properties: { ...blue.properties, addressPrefix: "10.26.3.0/24" },
  });
  // Introduce drift after the all-resource start gate, before the conditional PUT.
  const send = fake.transport.sendRequest.bind(fake.transport);
  fake.transport.sendRequest = async (req) => {
    const result = await send(req);
    if (new URL(req.url).pathname.endsWith("/usages")) {
      fake.resources.set(added.managedNsgId, {
        id: added.managedNsgId,
        properties: { provisioningState: "Succeeded" },
        etag: '"foreign"',
      });
    }
    return result;
  };
  async function finish(status: string) {
    await expect
      .poll(
        async () => {
          await worker.deploy(tenantId, id);
          return (await jobFor(id)).status;
        },
        { timeout: 8000 },
      )
      .toBe(status);
  }
  await finish("failed");
  const partial = (await (await get()).json()) as {
    status: string;
    canRetry: boolean;
    writes: { resourceId: string; status: string; error: string | null }[];
  };
  expect(partial).toMatchObject({ status: "failed", canRetry: true });
  expect(partial.writes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        resourceId: added.managedNsgId,
        status: "failed",
        error: "Drift",
      }),
      expect.objectContaining({
        resourceId: green,
        status: "failed",
        error: "Dependency failed.",
      }),
      expect.objectContaining({
        resourceId: subnet,
        status: "confirmed",
        error: null,
      }),
    ]),
  );
  const confirmed = fake.writes.slice();
  expect(confirmed).toHaveLength(2);
  const editorId = randomUUID();
  const scoped = await session(editorId, false);
  const grant = (role: string) =>
    app.inject({
      method: "PUT",
      url: "/api/access/assignments",
      cookies: owner,
      headers: { origin },
      payload: {
        kind: "user",
        scope: "zone:" + added.id,
        principalId: editorId,
        role,
      },
    });
  expect((await grant("viewer")).statusCode).toBe(204);
  expect(await (await get(scoped)).json()).toMatchObject({ canRetry: false });
  expect(
    ((await (await get(scoped)).json()) as typeof partial).writes
      .map((w) => w.resourceId)
      .sort(),
  ).toEqual([added.managedNsgId, green].sort());
  expect((await retry(scoped)).status).toBe(403);
  expect((await grant("editor")).statusCode).toBe(204);
  expect(await (await get(scoped)).json()).toMatchObject({ canRetry: true });
  expect(
    (
      await fetch(baseUrl + detail + "/retry", {
        method: "POST",
        headers: { ...headers(scoped), origin: "https://foreign.test" },
      })
    ).status,
  ).toBe(403);
  await db.schema
    .alterTable("audit_entry")
    .renameTo("offline_retry_audit")
    .execute();
  try {
    expect((await retry(scoped)).status).toBe(500);
  } finally {
    await db.schema
      .alterTable("offline_retry_audit")
      .renameTo("audit_entry")
      .execute();
  }
  const results = await Promise.all([retry(scoped), retry(scoped, replicaUrl)]);
  expect(results.map((r) => r.status).sort()).toEqual([202, 409]);
  expect(await (await get()).json()).toMatchObject({ canRetry: false });
  expect((await worker.due()).map((x) => x.id)).toContain(id);
  fake.resources.delete(added.managedNsgId);
  await finish("deployed");
  expect(fake.writes).toEqual([...confirmed, added.managedNsgId, green]);
  expect((await retry(owner)).status).toBe(409);
  const audit = await db
    .selectFrom("audit_entry")
    .selectAll()
    .where("action", "=", "retryArmDeployment")
    .where("result", "=", "queued")
    .execute();
  expect(audit).toMatchObject([{ actorId: editorId, setId: request.setId }]);
}, 30000);

it.each(["target", "previous", "drift"] as const)(
  "recovers %s readback after losing a worker lease",
  async (outcome) => {
    const owner = await armSession();
    const { id, fake, request, worker } = await onboard(owner, "Loss");
    const server = await app.listen({ host: "127.0.0.1", port: 0 });
    const headers = {
      origin,
      cookie: "__Host-nsgfw-session=" + owner["__Host-nsgfw-session"],
    };
    expect(
      (
        await fetch(server + "/api/versions", {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify(request),
        })
      ).status,
    ).toBe(201);
    const state = async () => {
      const response = await fetch(server + "/api/deployments/" + id + "/1", {
        headers,
      });
      expect(response.status).toBe(200);
      return (await response.json()) as {
        status: string;
        error: string | null;
      };
    };
    const lease = db.$extendTables<{
      arm_environment_lease: {
        environment_id: string;
        owner: string | null;
        expires_at: Date;
      };
    }>();
    const held = () =>
      lease
        .selectFrom("arm_environment_lease")
        .selectAll()
        .where("environment_id", "=", id)
        .executeTakeFirstOrThrow();
    const interrupted = new Worker(
      new URL("./interrupted-deployment.mjs", import.meta.url),
      {
        execArgv: [],
        workerData: { url: address.href, tenant: tenantId, env: id },
      },
    );
    try {
      const [step] = (await once(interrupted, "message")) as [ArmWrite];
      const original = await held();
      expect(original.owner).toBeTruthy();
      await worker.deploy(tenantId, id);
      expect(fake.history).toEqual([]);
      await expect
        .poll(async () => (await held()).expires_at.getTime())
        .toBeGreaterThan(original.expires_at.getTime());
      const target = step.target;
      if (target?.kind !== "nsg") throw new Error("Expected create NSG");
      if (outcome !== "previous")
        fake.resources.set(step.resource_id, {
          id: step.resource_id,
          etag: '"written"',
          location: target.location ?? "eastus",
          tags: target.tags,
          properties: {
            provisioningState: "Succeeded",
            flushConnection: target.flushConnection,
            securityRules: outcome === "target" ? target.rules : [],
          },
        });
      if (outcome === "drift") {
        // A stalled replica can still return after a takeover. Its result must be discarded.
        await lease
          .updateTable("arm_environment_lease")
          .set({ expires_at: new Date(0) })
          .where("environment_id", "=", id)
          .execute();
      } else {
        await interrupted.terminate();
        await worker.deploy(tenantId, id);
        expect(fake.history).toEqual([]);
      }
      await expect
        .poll(
          async () => {
            await worker.deploy(tenantId, id);
            return (await state()).status;
          },
          { timeout: 9000 },
        )
        .toBe(outcome === "drift" ? "failed" : "deployed");
      expect(fake.history[0]).toEqual({ method: "GET", id: step.resource_id });
      expect(fake.writes.filter((w) => w === step.resource_id)).toHaveLength(
        outcome === "previous" ? 1 : 0,
      );
      const attempts = await db
        .$extendTables<{
          arm_write_budget: {
            write_id: string;
            version: number;
            environment_id: string;
            reserved_at: Date;
            closed_at: Date;
            available_at: Date;
          };
        }>()
        .selectFrom("arm_write_budget")
        .selectAll()
        .where("write_id", "=", step.id)
        .where("version", "=", step.version)
        .where("environment_id", "=", id)
        .orderBy("reserved_at")
        .execute();
      expect(attempts).toHaveLength(outcome === "previous" ? 2 : 1);
      const abandoned = attempts[0];
      if (!abandoned) throw new Error("Missing interrupted attempt.");
      expect(
        abandoned.available_at.getTime() - abandoned.closed_at.getTime(),
      ).toBeGreaterThanOrEqual(315000);
      if (outcome === "drift") {
        const done = once(interrupted, "exit");
        interrupted.postMessage("resume");
        await done;
        expect(await state()).toMatchObject({
          status: "failed",
          error: "Drift",
        });
        expect(
          await deployments
            .selectFrom("arm_resource_write")
            .selectAll()
            .where("id", "=", step.id)
            .executeTakeFirst(),
        ).toMatchObject({ status: "failed", error: "Drift" });
      }
    } finally {
      await interrupted.terminate();
    }
  },
  20000,
);

it("retries one denied write inside the editor's Zone while another Zone remains failed", async () => {
  const owner = await armSession();
  const { id, fake, worker, subnet } = await onboard(owner, "Blue");
  const green = subnet.replace("/subnets/blue", "/subnets/green");
  const { added, request } = await stageDeploymentZone(
    owner,
    id,
    green,
    "Green",
  );
  expect((await post(app, owner, request)).statusCode).toBe(201);
  const live = fake.resources.get(subnet);
  if (!live) throw new Error("Missing fixture subnet");
  fake.resources.set(green, {
    ...live,
    id: green,
    properties: { ...live.properties, addressPrefix: "10.26.3.0/24" },
  });
  const send = fake.transport.sendRequest.bind(fake.transport);
  fake.transport.sendRequest = async (req) =>
    req.method === "PUT"
      ? {
          request: req,
          status: 403,
          headers: req.headers,
          bodyAsText: JSON.stringify({
            error: {
              code: "RequestDisallowedByPolicy",
              message: "private provider message",
            },
          }),
        }
      : send(req);
  async function settle() {
    await expect
      .poll(
        async () => {
          await worker.deploy(tenantId, id);
          return (await jobFor(id)).status;
        },
        { timeout: 8000 },
      )
      .toBe("failed");
  }
  await settle();
  const editor = randomUUID(),
    cookies = await session(editor, false);
  expect(
    (
      await app.inject({
        url: "/api/access/assignments",
        method: "PUT",
        cookies: owner,
        headers: { origin },
        payload: {
          scope: "zone:" + added.id,
          principalId: editor,
          kind: "user",
          role: "editor",
        },
      })
    ).statusCode,
  ).toBe(204);
  const path = "/api/deployments/" + id + "/1";
  const state = (await app.inject({ url: path, cookies })).json<{
    canRetry: boolean;
    writes: {
      id: string;
      resourceId: string;
      attempts: number;
      canRetry: boolean;
      error: string | null;
    }[];
  }>();
  expect(state.canRetry).toBe(false);
  const denied = state.writes.find((w) => w.resourceId === added.managedNsgId);
  expect(denied).toMatchObject({
    canRetry: true,
    attempts: 1,
    error: "ARM HTTP 403 RequestDisallowedByPolicy",
  });
  if (!denied) throw new Error("Missing denied write");
  const retry = (suffix: string) =>
    app.inject({
      url: path + "/retry" + suffix,
      method: "POST",
      cookies,
      headers: { origin },
    });
  expect((await retry("")).statusCode).toBe(403);
  expect(
    (await retry("?" + new URLSearchParams({ writeId: denied.id }).toString()))
      .statusCode,
  ).toBe(202);
  fake.transport.sendRequest = send;
  await settle();
  expect(fake.writes).toEqual([added.managedNsgId, green]);
  expect(
    (await app.inject({ url: path, cookies: owner })).json(),
  ).toMatchObject({ status: "failed", canRetry: true });
}, 30000);

it("replays an acknowledged subnet write from a fresh ETag after a long outage", async () => {
  const owner = await armSession();
  const { id, fake, worker, request, subnet } = await onboard(
    owner,
    "Baseline",
  );
  expect((await post(app, owner, request)).statusCode).toBe(201);
  const previous = structuredClone(fake.resources.get(subnet));
  if (!previous) throw new Error("Missing fixture subnet");
  await expect
    .poll(
      async () => {
        await worker.deploy(tenantId, id);
        return fake.writes.includes(subnet);
      },
      { timeout: 8000 },
    )
    .toBe(true);
  await deployments
    .updateTable("arm_resource_write")
    .set({ retry_started_at: new Date(Date.now() - 31 * 60000) })
    .where("environment_id", "=", id)
    .where("status", "=", "inflight")
    .execute();
  const interrupted = new Worker(
    new URL("./interrupted-deployment.mjs", import.meta.url),
    {
      execArgv: [],
      workerData: { url: address.href, tenant: tenantId, env: id },
    },
  );
  try {
    const [step] = (await once(interrupted, "message")) as [ArmWrite];
    expect(step).toMatchObject({
      resource_id: subnet,
      status: "inflight",
      accepted: true,
    });
  } finally {
    await interrupted.terminate();
  }
  // The monitor is terminal. Azure still has the previous owned association
  // but another actor updated an unowned field and changed the ETag.
  previous.etag = '"after-outage"';
  previous.properties.routeTable = { id: "after-outage" };
  fake.resources.set(subnet, previous);
  await expect
    .poll(
      async () => {
        await worker.deploy(tenantId, id);
        return (await jobFor(id)).status;
      },
      { timeout: 9000 },
    )
    .toBe("deployed");
  expect(fake.writes.filter((w) => w === subnet)).toHaveLength(2);
  expect(fake.writes.filter((w) => w !== subnet)).toHaveLength(1);
  expect(fake.resources.get(subnet)?.properties.routeTable).toEqual({
    id: "after-outage",
  });
}, 18000);

it("checks every pinned resource and regional usage through loopback before publishing the human Commit", async () => {
  const owner = await armSession();
  const north = await onboard(owner, "North", "westus");
  const south = await onboard(owner, "South");
  const { request } = south;
  let drift = true,
    full = true,
    throttle = true;
  const reads: { id: string; time: number }[] = [];
  const provider = createServer((req, res) => {
    const id = new URL(req.url ?? "/", "http://localhost").pathname;
    reads.push({ id, time: Date.now() });
    if (throttle) {
      throttle = false;
      res.writeHead(429, { "retry-after": "1" }).end();
    } else if (id.endsWith("/usages")) {
      res.end(
        JSON.stringify({
          value: [
            {
              name: { value: "NetworkSecurityGroups" },
              currentValue:
                full &&
                id.startsWith("/subscriptions/" + south.subscription + "/")
                  ? 100
                  : 99,
              limit: 100,
            },
          ],
        }),
      );
    } else if (id === north.subnet || id === south.subnet) {
      res.end(
        JSON.stringify({
          id,
          properties: {
            provisioningState: "Succeeded",
            networkSecurityGroup:
              drift && id === south.subnet ? { id: "foreign" } : null,
          },
        }),
      );
    } else res.writeHead(404).end();
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const socket = provider.address();
  if (!socket || typeof socket === "string")
    throw new Error("Missing fixture port.");
  const reader = deploymentArm(
    fakeCredential,
    sharedReadBudget(db),
    loopbackReadTransport(socket.port),
  );
  const api = await buildAppServer(undefined, {
    ...options,
    commitPrecheck: commitPrecheck(db, tenantId, reader),
  });
  try {
    const baseUrl = await api.listen({ host: "127.0.0.1", port: 0 });
    const publish = () =>
      fetch(baseUrl + "/api/versions", {
        method: "POST",
        headers: {
          cookie: "__Host-nsgfw-session=" + owner["__Host-nsgfw-session"],
          origin,
          "content-type": "application/json",
        },
        body: JSON.stringify(request),
      });
    const unchanged = async () => {
      expect((await workspace(owner)).changeSet).toMatchObject({
        id: request.setId,
        revision: request.revision,
      });
      expect((await workspace(owner)).token).toBe(request.token);
      expect(
        await db.selectFrom("rule_base_version").select("number").execute(),
      ).toEqual([{ number: 0 }]);
      expect(
        await deployments
          .selectFrom("arm_deployment")
          .select("version")
          .execute(),
      ).toEqual([]);
    };
    const blocked = await publish();
    expect(await blocked.json()).toMatchObject({
      reason: "precheckFailed",
      detail: "Drift: " + south.subnet,
    });
    expect(blocked.status).toBe(409);
    const [first, retry] = reads;
    if (!first || !retry) throw new Error("Missing throttled read or retry.");
    expect(first.id).toBe(retry.id);
    expect(retry.time - first.time).toBeGreaterThanOrEqual(990);
    expect(new Set(reads.map((r) => r.id))).toEqual(
      new Set([
        north.nsg,
        north.subnet,
        south.nsg,
        south.subnet,
        "/subscriptions/" +
          north.subscription +
          "/providers/Microsoft.Network/locations/westus/usages",
        "/subscriptions/" +
          south.subscription +
          "/providers/Microsoft.Network/locations/eastus/usages",
      ]),
    );
    await unchanged();
    drift = false;
    const limited = await publish();
    expect(await limited.json()).toMatchObject({
      reason: "precheckFailed",
      detail: "NSG limit exceeded in " + south.subscription + "/eastus",
    });
    await unchanged();
    full = false;
    expect((await publish()).status).toBe(201);
    const before = reads.length;
    expect((await publish()).status).toBe(200);
    expect(reads).toHaveLength(before);
  } finally {
    await api.close();
    await new Promise<void>((resolve, reject) => {
      provider.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }
}, 30000);

it("blocks the whole Deployment on later-subnet drift and reruns the gate on REST retry", async () => {
  const owner = await armSession();
  const { worker, fake, id, request, subnet } = await onboard(owner, "Drift");
  expect((await post(app, owner, request)).statusCode).toBe(201);
  const live = fake.resources.get(subnet);
  if (!live) throw new Error("Missing fixture subnet.");
  live.properties.networkSecurityGroup = { id: "foreign" };
  await worker.deploy(tenantId, id);
  expect(await jobFor(id)).toMatchObject({
    status: "failed",
    error: "Drift: " + subnet,
  });
  expect(fake.writes).toEqual([]);
  delete live.properties.networkSecurityGroup;
  fake.control.nsgLimit = 0;
  const retry = () =>
    app.inject({
      method: "POST",
      url: "/api/deployments/" + id + "/1/retry",
      headers: { origin },
      cookies: owner,
    });
  expect((await retry()).statusCode).toBe(202);
  await worker.deploy(tenantId, id);
  const limited = await jobFor(id);
  expect(limited.status).toBe("failed");
  expect(limited.error).toContain("NSG limit exceeded");
  expect(fake.writes).toEqual([]);
  fake.control.nsgLimit = 1;
  expect((await retry()).statusCode).toBe(202);
  await worker.deploy(tenantId, id);
  expect(fake.writes).toHaveLength(1);
}, 20000);

it("rebuilds the regional budget at takeover and defers the 501st write until a reservation expires", async () => {
  const owner = await armSession();
  const { id, request, worker, fake, subnet } = await onboard(owner, "Budget");
  const subscription = subnet.split("/")[2];
  if (!subscription) throw new Error("Missing fixture subscription.");
  const prefix = subscription + "/eastus/";
  const budget = db.$extendTables<{
    arm_write_budget: { subscription: string; available_at: Date };
  }>();
  await budget
    .insertInto("arm_write_budget")
    .values(
      Array.from({ length: 499 }, (_, slot) => ({
        subscription: prefix + String(slot),
        available_at: new Date(Date.now() + 300000),
      })),
    )
    .execute();
  expect((await post(app, owner, request)).statusCode).toBe(201);
  await worker.deploy(tenantId, id);
  expect(fake.writes).toHaveLength(1);
  const last = await budget
    .selectFrom("arm_write_budget")
    .select("available_at")
    .where("subscription", "=", prefix + "499")
    .executeTakeFirstOrThrow();
  expect(last.available_at.getTime() - Date.now()).toBeGreaterThan(290000);
  const leases = db.$extendTables<{
    arm_deployment: { environment_id: string; prechecked: boolean };
    arm_resource_write: { environment_id: string; region: string | null };
    arm_environment_lease: {
      environment_id: string;
      owner: string;
      expires_at: Date;
    };
  }>();
  // Simulate an accepted pre-022 intent. Its new columns still have the migration defaults.
  await leases
    .updateTable("arm_deployment")
    .set({ prechecked: false })
    .where("environment_id", "=", id)
    .execute();
  await leases
    .updateTable("arm_resource_write")
    .set({ region: null })
    .where("environment_id", "=", id)
    .execute();
  await leases
    .updateTable("arm_environment_lease")
    .set({ owner: randomUUID(), expires_at: new Date(0) })
    .where("environment_id", "=", id)
    .execute();
  await worker.deploy(tenantId, id);
  await worker.deploy(tenantId, id);
  expect(fake.writes).toHaveLength(1);
  const pending = await deployments
    .selectFrom("arm_resource_write")
    .selectAll()
    .where("environment_id", "=", id)
    .where("status", "=", "pending")
    .executeTakeFirstOrThrow();
  expect(pending.due_at.getTime() - Date.now()).toBeGreaterThan(290000);
  await budget
    .updateTable("arm_write_budget")
    .set({ available_at: new Date(0) })
    .where("subscription", "=", prefix + "0")
    .execute();
  await deployments
    .updateTable("arm_resource_write")
    .set({ due_at: new Date(0) })
    .where("id", "=", pending.id)
    .execute();
  await worker.deploy(tenantId, id);
  expect(fake.writes).toHaveLength(2);
}, 20000);

it.each(["revision", "head"] as const)(
  "revalidates the %s after Stage 1 without blocking interactive changes",
  async (change) => {
    const owner = await armSession();
    const request = await edit(owner, "first", "First", "create");
    const peer = await session("concurrent");
    const other =
      change === "head"
        ? await edit(peer, "other", "Other", "create")
        : undefined;
    const signals = new EventEmitter();
    const checking = once(signals, "checking");
    const released = once(signals, "release");
    const api = await buildAppServer(undefined, {
      ...options,
      commitPrecheck: async () => {
        signals.emit("checking");
        await released;
        return null;
      },
    });
    try {
      const publishing = post(api, owner, request).then((r) => r);
      try {
        await checking;
        if (other) expect((await post(app, peer, other)).statusCode).toBe(201);
        else await edit(owner, "first", "Revised", "edit");
      } finally {
        signals.emit("release");
      }
      const result = await publishing;
      expect(result.statusCode).toBe(409);
      expect(result.json()).toEqual({
        reason: change === "head" ? "rebaseRequired" : "staleRevision",
      });
      expect((await workspace(owner)).changeSet?.id).toBe(request.setId);
    } finally {
      signals.emit("release");
      await api.close();
    }
  },
  20000,
);

it("continues a healthy Zone after a Stage 2 Writer denial in the same Environment", async () => {
  const owner = await armSession(),
    a = await onboard(owner, "Blue"),
    subscription = randomUUID();
  const secondary = JSON.parse(
    JSON.stringify(a.observation)
      .replaceAll(a.subscription, subscription)
      .replaceAll("10.26.", "10.27."),
  ) as typeof a.observation;
  await db
    .updateTable("environment")
    .set({
      scope: JSON.stringify({
        kind: "subscriptions",
        subscriptionIds: [a.subscription, subscription],
      }),
    })
    .where("id", "=", a.id)
    .execute();
  await db
    .insertInto("environment_member")
    .values({
      resource: "/subscriptions/" + subscription,
      environment_id: a.id,
    })
    .execute();
  const obs = {
    ...a.observation,
    subnets: [...a.observation.subnets, ...secondary.subnets],
    vnets: [...a.observation.vnets, ...secondary.vnets],
    naming: {
      ...a.observation.naming,
      subscriptions: {
        ...a.observation.naming.subscriptions,
        ...secondary.naming.subscriptions,
      },
      resourceGroups: [
        ...a.observation.naming.resourceGroups,
        ...secondary.naming.resourceGroups,
      ],
    },
  };
  await saveNetworkRead(db, a.id, 1, obs);
  const b = a.subnet.replace(a.subscription, subscription);
  const { request } = await stageDeploymentZone(owner, a.id, b, "Green");
  expect((await post(app, owner, request)).statusCode).toBe(201);
  const live = a.fake.resources.get(a.subnet);
  if (!live) throw new Error("Missing fixture subnet.");
  a.fake.resources.set(b, {
    ...live,
    id: b,
    properties: { ...live.properties, addressPrefix: "10.27.2.0/24" },
  });
  const allow = a.access.permissions.bind(a.access);
  a.access.permissions = async (scope) =>
    scope.endsWith(subscription) ? [] : allow(scope);
  await a.worker.deploy(tenantId, a.id);
  const state = (
    await app.inject({ url: "/api/deployments/" + a.id + "/1", cookies: owner })
  ).json<{
    writes: { resourceId: string; status: string; error: string | null }[];
  }>();
  const denied = state.writes.filter((w) =>
    w.resourceId.includes(subscription),
  );
  expect(denied).toHaveLength(2);
  expect(
    denied.every(
      (w) => w.status === "failed" && w.error?.includes("permissions"),
    ),
  ).toBe(true);
  await expect
    .poll(async () => {
      await a.worker.deploy(tenantId, a.id);
      return (await jobFor(a.id)).status;
    })
    .toBe("failed");
  expect(a.fake.writes).toEqual([a.nsg, a.subnet]);
  a.access.permissions = allow;
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/deployments/" + a.id + "/1/retry",
        headers: { origin },
        cookies: owner,
      })
    ).statusCode,
  ).toBe(202);
  await expect
    .poll(async () => {
      await a.worker.deploy(tenantId, a.id);
      return (await jobFor(a.id)).status;
    })
    .toBe("deployed");
  expect(a.fake.writes).toHaveLength(4);
}, 20000);

it("persists the Stage 2 Retry-After deadline across worker sweeps", async () => {
  const owner = await armSession(),
    a = await onboard(owner, "Throttle");
  expect((await post(app, owner, a.request)).statusCode).toBe(201);
  const original = a.fake.transport.sendRequest.bind(a.fake.transport);
  a.fake.transport.sendRequest = async (req) => {
    if (req.method === "GET" && new URL(req.url).pathname === a.nsg) {
      const result = await original(req);
      result.status = 429;
      result.headers.set("retry-after", "60");
      return result;
    }
    return original(req);
  };
  await a.worker.deploy(tenantId, a.id);
  const prechecks = db.$extendTables<{
    arm_deployment: { environment_id: string; precheck_due_at: Date };
  }>();
  const deadline = await prechecks
    .selectFrom("arm_deployment")
    .select("precheck_due_at")
    .where("environment_id", "=", a.id)
    .executeTakeFirstOrThrow();
  expect(deadline.precheck_due_at.getTime() - Date.now()).toBeGreaterThan(
    59000,
  );
  expect(await a.worker.due()).toEqual([]);
  const before = a.fake.history.length;
  await a.worker.deploy(tenantId, a.id);
  expect(a.fake.history).toHaveLength(before);
  await prechecks
    .updateTable("arm_deployment")
    .set({ precheck_due_at: new Date(0) })
    .where("environment_id", "=", a.id)
    .execute();
  expect(await a.worker.due()).toEqual([{ id: a.id, tenant_id: tenantId }]);
  a.fake.transport.sendRequest = original;
  // The shared read pacer still holds the same provider deadline.
  await a.worker.deploy(tenantId, a.id);
  expect((await jobFor(a.id)).status).toBe("running");
  expect(await a.worker.due()).toEqual([]);
  await prechecks
    .updateTable("arm_deployment")
    .set({ precheck_due_at: new Date(0) })
    .where("environment_id", "=", a.id)
    .execute();
  await db
    .$extendTables<{
      azure_read_budget: { scope: string; available_at: Date };
    }>()
    .updateTable("azure_read_budget")
    .set({ available_at: new Date(0) })
    .where("scope", "=", "arm:" + a.subscription)
    .execute();
  await a.worker.deploy(tenantId, a.id);
  expect(a.fake.writes).toEqual([a.nsg]);
}, 20000);

it("charges five minutes from the outbound attempt after Audit backpressure", async () => {
  const owner = await armSession(),
    a = await onboard(owner, "Window");
  expect((await post(app, owner, a.request)).statusCode).toBe(201);
  const signals = new EventEmitter();
  const held = once(signals, "held"),
    released = once(signals, "release");
  let checked = false,
    blocked = false,
    locking: Promise<unknown> | undefined,
    dispatched = 0;
  const dbs = db.$extendTables<{
    audit_stdout: { singleton: boolean };
    arm_write_budget: { subscription: string; available_at: Date };
  }>();
  const original = a.fake.transport.sendRequest.bind(a.fake.transport);
  a.fake.transport.sendRequest = async (req) => {
    if (req.method === "PUT") dispatched = Date.now();
    const result = await original(req);
    if (new URL(req.url).pathname.endsWith("/usages")) checked = true;
    else if (checked && !blocked && req.method === "GET") {
      blocked = true;
      locking = dbs.transaction().execute(async (trx) => {
        await trx
          .selectFrom("audit_stdout")
          .select("singleton")
          .forUpdate()
          .executeTakeFirstOrThrow();
        signals.emit("held");
        await released;
      });
      await held;
    }
    return result;
  };
  const pending = a.worker.deploy(tenantId, a.id);
  try {
    await held;
    const get = () =>
      dbs
        .selectFrom("arm_write_budget")
        .select("available_at")
        .where("subscription", "=", a.subscription + "/eastus/0")
        .executeTakeFirst();
    await expect.poll(async () => !!(await get())).toBe(true);
    await new Promise((r) => setTimeout(r, 1700));
    signals.emit("release");
    await locking;
    await pending;
    const attempt = await get();
    if (!attempt) throw new Error("Missing write attempt.");
    const end = attempt.available_at.getTime();
    expect(dispatched).toBeGreaterThan(0);
    expect(end - dispatched).toBeGreaterThanOrEqual(299990);
  } finally {
    signals.emit("release");
    await locking;
    await pending;
  }
}, 20000);

it("defers an eleventh regional write until an accepted operation clears", async () => {
  const owner = await armSession(),
    a = await onboard(owner, "First");
  a.fake.control.completed = false;
  const initial = a.observation.subnets.find((s) => s.id === a.subnet);
  if (!initial) throw new Error("Missing subnet observation.");
  const extras = Array.from({ length: 10 }, (_, i) => ({
    ...initial,
    id: a.subnet.replace(/blue$/, "extra" + String(i)),
    name: "extra" + String(i),
    prefixes: ["10.26." + String(i + 10) + ".0/24"],
  }));
  await saveNetworkRead(db, a.id, 1, {
    ...a.observation,
    subnets: [...a.observation.subnets, ...extras],
  });

  const live = a.fake.resources.get(a.subnet);
  if (!live) throw new Error("Missing fixture subnet.");
  for (const x of extras) {
    a.fake.resources.set(x.id, {
      ...live,
      id: x.id,
      properties: { ...live.properties, addressPrefix: x.prefixes[0] },
    });
    await stageDeploymentZone(owner, a.id, x.id, x.name);
  }
  const other = await onboard(owner, "West", "westus");
  expect((await post(app, owner, other.request)).statusCode).toBe(201);
  await a.worker.deploy(tenantId, a.id);
  const rows = await deployments
    .selectFrom("arm_resource_write")
    .selectAll()
    .where("environment_id", "=", a.id)
    .where("status", "=", "inflight")
    .execute();
  expect(rows).toHaveLength(10);
  expect(a.fake.writes).toHaveLength(10);
  const deferred = await deployments
    .selectFrom("arm_resource_write")
    .selectAll()
    .where("environment_id", "=", a.id)
    .where("status", "=", "pending")
    .where("due_at", ">", new Date())
    .executeTakeFirstOrThrow();
  await other.worker.deploy(tenantId, other.id);
  expect(other.fake.writes).toEqual([other.nsg]);
  a.fake.control.completed = true;
  await expect
    .poll(
      async () => {
        await a.worker.deploy(tenantId, a.id);
        return (await jobFor(a.id)).status;
      },
      { timeout: 15000 },
    )
    .toBe("deployed");
  expect(
    (
      await deployments
        .selectFrom("arm_resource_write")
        .select("status")
        .where("id", "=", deferred.id)
        .executeTakeFirstOrThrow()
    ).status,
  ).toBe("confirmed");
}, 60000);

it("charges an ambiguous HTTP 500 and reconciles the applied PUT before another attempt", async () => {
  const owner = await armSession();
  const { id, worker, fake, nsg, request } = await onboard(owner, "Ambiguous");
  expect((await post(app, owner, request)).statusCode).toBe(201);
  const send = fake.transport.sendRequest.bind(fake.transport);
  fake.transport.sendRequest = async (req) => {
    const response = await send(req);
    if (req.method === "PUT" && new URL(req.url).pathname === nsg)
      response.status = 500;
    return response;
  };
  await worker.deploy(tenantId, id);
  const attempts = db.$extendTables<{
    arm_write_budget: {
      version: number;
      environment_id: string;
      write_id: string;
      closed_at: Date;
      available_at: Date;
    };
  }>();
  const attempt = await attempts
    .selectFrom("arm_write_budget")
    .selectAll()
    .where("environment_id", "=", id)
    .executeTakeFirstOrThrow();
  expect(
    attempt.available_at.getTime() - attempt.closed_at.getTime(),
  ).toBeGreaterThanOrEqual(300000);
  const step = await deployments
    .selectFrom("arm_resource_write")
    .selectAll()
    .where("version", "=", attempt.version)
    .where("id", "=", attempt.write_id)
    .executeTakeFirstOrThrow();
  expect(step).toMatchObject({ status: "inflight", error: "ARM HTTP 500" });
  await expect
    .poll(async () => {
      await worker.deploy(tenantId, id);
      return (await jobFor(id)).status;
    })
    .toBe("deployed");
  expect(
    fake.history.filter((h) => h.method === "PUT" && h.id === nsg),
  ).toHaveLength(1);
}, 20000);
