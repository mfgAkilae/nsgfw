import { randomUUID, randomBytes, createHash } from "node:crypto";
import {
  afterAll,
  afterEach,
  assert,
  beforeEach,
  expect,
  it,
  vi,
} from "vitest";
import {
  openDatabase,
  migrateJobQueue,
  startInstanceWorker,
  sharedReadBudget,
  armWriteWaits,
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
  armSecurityRules,
  createTranslationSnapshot,
  versionWriteState,
  engineVersion,
  type ManagedNsg,
  type WriteEdge,
  type DraftPreview,
} from "@nsgfw/engine";
import { armDeploymentJobs } from "../src/arm-deployment.js";
import { deploymentArm, type EnvironmentAccess } from "@nsgfw/azure";
import { deploymentFixture } from "../../../packages/azure/test/deployment-fixture.js";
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
  fake.control.retryAfter = 120;
  await expect
    .poll(async () => {
      await run();
      return fake.control.retryAfter;
    })
    .toBe(0);
  const calls = fake.history.length;
  await run();
  expect(fake.history).toHaveLength(calls);
  await publishRule("superseding-rule");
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

async function onboard(owner: Cookies, name: string) {
  const id = randomUUID(),
    subscription = randomUUID();
  const observation = JSON.parse(
    JSON.stringify(onboardingFixture()).replaceAll(
      "aaa00000-0000-4000-8000-000000000002",
      subscription,
    ),
  ) as ReturnType<typeof onboardingFixture>;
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
  const { request } = await stageDeploymentZone(owner, id, subnet, name);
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
  return { id, request, fake, access, worker, subnet, observation };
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
    settle_sweep_active: boolean;
    settle_from: Date;
    write_order_cycle: WriteEdge[] | null;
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
    dependencies: string;
    retry_started_at: Date;
    succeeded_at: Date | null;
    confirmed_at: Date | null;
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

// Example 11 of the planner's worked examples, through a real edit, preview,
// publication and the normal ARM worker. Subscribe both NSGs to the mock only.
async function crossingDeployment(cycle = false, peerEnvironment?: string) {
  const owner = await armSession();
  const nsgRoot = vnetId.replace(
    /virtualnetworks\/estate$/,
    "networksecuritygroups/",
  );
  const makeZone = (id: string, prefix: string) => ({
    ...zone,
    id,
    name: id,
    subnetId: vnetId + "/subnets/" + id,
    managedNsgId: nsgRoot + id,
    prefixes: [prefix],
  });
  // The opening NSG sorts first by ID. Only the plan puts the closer first.
  const web = makeZone("web", "10.0.1.0/24"),
    api = makeZone("api", "10.0.2.0/24");
  if (peerEnvironment) {
    const peerSubscription = randomUUID();
    const peer = await db
      .selectFrom("environment")
      .selectAll()
      .where("id", "=", envId)
      .executeTakeFirstOrThrow();
    await db
      .insertInto("environment")
      .values({
        ...peer,
        id: peerEnvironment,
        name: "Peer",
        scope: JSON.stringify({
          kind: "subscriptions",
          subscriptionIds: [peerSubscription],
        }),
      })
      .execute();
    await db
      .insertInto("environment_member")
      .values({
        environment_id: peerEnvironment,
        resource: "/subscriptions/" + peerSubscription,
      })
      .execute();
    api.environmentId = peerEnvironment;
    api.subnetId = api.subnetId.replace(subscriptionId, peerSubscription);
    api.vnetId = api.vnetId.replace(subscriptionId, peerSubscription);
    api.managedNsgId = api.managedNsgId.replace(
      subscriptionId,
      peerSubscription,
    );
  }
  const ssh = {
    kind: "service",
    id: "ssh",
    name: "SSH",
    protocol: "tcp",
    ports: { from: 22, to: 22 },
  };
  const rdp = {
    ...ssh,
    id: "rdp",
    name: "RDP",
    ports: { from: 3389, to: 3389 },
  };
  const outbound = (id: string, source: string): Rule => ({
    id,
    name: id,
    enabled: true,
    action: "allow",
    source: [source],
    destination: ["vnet"],
    service: [id],
    owner: { kind: "group", id: "net" },
    comment: "",
    ticketReference: "",
  });
  const initial = ruleBaseSchema.parse({
    ...base,
    zones: [web, api],
    rules: [
      outbound("ssh", web.id),
      ...(cycle ? [outbound("rdp", api.id)] : []),
    ],
    addresses: [
      {
        kind: "serviceTag",
        id: "vnet",
        name: "Virtual network",
        tag: "VirtualNetwork",
      },
    ],
    services: [ssh, rdp],
  });
  const peerVnets = [web, api].map((z) => ({
    id: z.vnetId,
    name: z.id,
    region: "eastus",
    addressSpaces: z.prefixes,
    peerings: [
      {
        remoteVnetId: z === web ? api.vnetId : web.vnetId,
        connected: true,
        allowVirtualNetworkAccess: true,
        coversWholeVnet: true,
      },
    ],
  }));
  const pins = {
    ...inventory,
    vnets: peerEnvironment ? peerVnets : inventory.vnets,
    subnets: initial.zones.map((z) => ({
      id: z.subnetId,
      vnetId: z.vnetId,
      prefixes: z.prefixes,
      region: "eastus",
    })),
  };
  if (peerEnvironment)
    for (const z of [web, api])
      await saveNetworkRead(db, z.environmentId, 1, {
        vnets: peerVnets.filter((v) => v.id === z.vnetId),
        subnets: [],
        networkInterfaces: [],
        privateEndpoints: [],
        privateEndpointSubnetIds: [],
      });
  const compiled = createTranslationSnapshot(initial, pins);
  const state = versionWriteState(compiled);
  await db.deleteFrom("rule_base_value").execute();
  await db.deleteFrom("deployed_state").execute();
  await db
    .updateTable("legacy_version_translation")
    .set({
      inventory: JSON.stringify(pins),
      nsgs: JSON.stringify(compiled.nsgs),
      usage: JSON.stringify(compiled.usage),
      placements: JSON.stringify(compiled.placements),
    })
    .where("version", "=", 0)
    .execute();
  for (const [kind, values] of [
    ["zone", initial.zones],
    ["address", initial.addresses],
    ["service", initial.services],
    ["rule", initial.rules],
  ] as const)
    for (const value of values)
      await db
        .insertInto("rule_base_value")
        .values({
          kind,
          id: value.id,
          value: JSON.stringify(value),
          first_version: 0,
          end_version: null,
        })
        .execute();
  const fake = deploymentFixture(web.subnetId);
  fake.control.visible = true;
  for (const value of state.nsgs) {
    const id = value.managedNsgId;
    await db
      .insertInto("deployed_state")
      .values({
        environment_id: id === api.managedNsgId ? api.environmentId : envId,
        kind: "nsg",
        resource_id: id,
        value: JSON.stringify(value),
      })
      .execute();
    fake.resources.set(id, {
      id,
      etag: '"old"',
      location: "eastus",
      properties: {
        securityRules: armSecurityRules(value),
        provisioningState: "Succeeded",
      },
    });
  }
  for (const value of state.subnets) {
    const id = value.subnetId;
    await db
      .insertInto("deployed_state")
      .values({
        environment_id: id === api.subnetId ? api.environmentId : envId,
        kind: "subnet",
        resource_id: id,
        value: JSON.stringify(value),
      })
      .execute();
    fake.resources.set(id, {
      id,
      etag: '"subnet"',
      properties: {
        networkSecurityGroup: { id: value.nsgId },
        provisioningState: "Succeeded",
      },
    });
  }
  // The review sees one Zone already at its target. An older worker can
  // subsequently confirm a different baseline before this Version plans.
  const webBaseline = state.nsgs.find(
    (n) => n.managedNsgId === web.managedNsgId,
  );
  assert.isDefined(webBaseline);
  async function setWebBaseline(value: (typeof state.nsgs)[number]) {
    await db
      .updateTable("deployed_state")
      .set({ value: JSON.stringify(value) })
      .where("resource_id", "=", web.managedNsgId)
      .execute();
  }
  if (peerEnvironment) {
    const desired = createTranslationSnapshot(
      {
        ...initial,
        rules: initial.rules.map((rule) => ({
          ...rule,
          source: ["vnet"],
          destination: [rule.id === "ssh" ? api.id : web.id],
        })),
      },
      pins,
    );
    const policy = desired.nsgs.find((n) => n.zoneId === web.id);
    assert.isDefined(policy);
    await setWebBaseline(policy);
  }
  const makeWorker = () =>
    armDeploymentJobs(
      db,
      tenantId,
      deploymentAccess(),
      deploymentArm(fakeCredential, sharedReadBudget(db), fake.transport),
    );
  const moveToInbound = (id: string, destination: string, ready: boolean) =>
    edit(
      owner,
      id,
      id,
      "edit",
      {
        ...outbound(id, destination),
        source: ["vnet"],
        destination: [destination],
      },
      ready,
    );
  let request = await moveToInbound("ssh", api.id, !cycle);
  if (cycle) request = await moveToInbound("rdp", web.id, false);
  const preview = async () =>
    (
      await app.inject({
        cookies: owner,
        url:
          "/api/change-sets/" +
          request.setId +
          "/previews/" +
          String(request.revision),
      })
    ).json<{ artifact: DraftPreview | null }>().artifact;
  const waiting = () =>
    armWriteWaits(db, tenantId, envId, 1, ["nsg:" + api.managedNsgId]);
  const closing = () =>
    deployments
      .selectFrom("arm_resource_write")
      .selectAll()
      .where("version", "=", 1)
      .where("id", "=", "nsg:" + web.managedNsgId)
      .executeTakeFirstOrThrow();
  return {
    owner,
    request,
    preview,
    fake,
    makeWorker,
    openingId: api.managedNsgId,
    closingId: web.managedNsgId,
    restoreBaseline: () => setWebBaseline(webBaseline),
    waiting,
    closing,
  };
}

it("blocks a cyclic Change set at validation and reports each causal flow through REST", async () => {
  const { owner, request, preview } = await crossingDeployment(true);
  await expect
    .poll(async () => (await preview())?.status, { timeout: 10000 })
    .toBe("blocked");
  const artifact = await preview();
  if (artifact?.status !== "blocked" || artifact.reason !== "notOrderable")
    throw new Error("Expected a write cycle");
  expect(
    artifact.cycle.flatMap((edge) =>
      edge.crossings.map((c) => [
        c.sourceZone,
        c.destinationZone,
        c.witness.destinationPort,
      ]),
    ),
  ).toEqual(
    expect.arrayContaining([
      ["web", "api", 22],
      ["api", "web", 3389],
    ]),
  );
  const response = await post(app, owner, request);
  expect(response.statusCode).toBe(409);
  expect(response.json()).toEqual({
    reason: "notOrderable",
    cycle: artifact.cycle,
  });
  expect(
    await deployments.selectFrom("arm_deployment").selectAll().execute(),
  ).toEqual([]);
}, 20000);

it("holds the opening write behind a failed closer with its error and Crossing flow", async () => {
  const { owner, request, fake, makeWorker, closingId, openingId, waiting } =
    await crossingDeployment();
  expect((await post(app, owner, request)).statusCode).toBe(201);
  // The worker consumes the same immutable Version fact that #99 publishes.
  await pinCrossingSettle(7);
  const live = fake.resources.get(closingId);
  if (!live) throw new Error("Missing closing NSG.");
  delete live.etag;
  const worker = makeWorker();
  await worker.deploy(tenantId, envId);
  await worker.deploy(tenantId, envId);
  expect(fake.writes).toEqual([]);
  expect(await jobFor(envId)).toMatchObject({ status: "failed" });
  expect(await waiting()).toMatchObject([
    {
      writeId: "nsg:" + openingId,
      dependencyId: "nsg:" + closingId,
      dependencyStatus: "failed",
      dependencyError: "Missing or invalid ARM resource ETag.",
      readyAt: null,
      seconds: 7,
      wait: "settle",
      crossings: [{ witness: { destinationPort: 22 } }],
    },
  ]);
  expect(
    await armWriteWaits(db, randomUUID(), envId, 1, ["nsg:" + openingId]),
  ).toEqual([]);
}, 20000);

it("durably checkpoints Succeeded, takes a full Settle time on restart and releases the opening write once", async () => {
  const {
    owner,
    request,
    preview,
    fake,
    makeWorker,
    closingId,
    openingId,
    waiting,
    closing,
  } = await crossingDeployment();
  expect(await preview()).toMatchObject({
    status: "ready",
    plan: { steps: [["nsg:" + closingId], ["nsg:" + openingId]] },
  });
  expect((await post(app, owner, request)).statusCode).toBe(201);
  const first = makeWorker();
  await first.deploy(tenantId, envId);
  expect(fake.writes).toEqual([closingId]);
  expect(await closing()).toMatchObject({
    status: "inflight",
    succeeded_at: null,
  });
  fake.control.completed = true;
  const target = fake.resources.get(closingId);
  if (!target) throw new Error("Missing target NSG.");
  target.properties.provisioningState = "Updating"; // Monitor Succeeded, but the target GET still lags.
  await expect
    .poll(
      async () => {
        await first.deploy(tenantId, envId);
        return (await closing()).succeeded_at;
      },
      { timeout: 4000 },
    )
    .not.toBeNull();
  const succeeded = (await closing()).succeeded_at;
  if (!succeeded) throw new Error("Missing ARM success timestamp.");
  expect((await closing()).confirmed_at).toBeNull();
  expect(await waiting()).toMatchObject([
    { dependencyStatus: "inflight", readyAt: null },
  ]);
  target.properties.provisioningState = "Succeeded";
  await expect
    .poll(
      async () => {
        await first.deploy(tenantId, envId);
        return (await closing()).status;
      },
      { timeout: 5000 },
    )
    .toBe("confirmed");
  const [before] = await waiting();
  if (!before?.readyAt) throw new Error("Missing Crossing deadline.");
  expect(before.readyAt.getTime()).toBe(succeeded.getTime() + 10000);
  const replacement = makeWorker();
  await replacement.deploy(tenantId, envId);
  const [after] = await waiting();
  const due = after?.readyAt?.getTime();
  if (!due) throw new Error("Missing recovery deadline.");
  expect(due).toBeGreaterThan(before.readyAt.getTime());
  await replacement.deploy(tenantId, envId);
  expect((await waiting())[0]?.readyAt?.getTime()).toBe(due);
  // Model a worker losing its connection inside the locked sweep. An older
  // standby must take a fresh interval too, then keep it on subsequent sweeps.
  await deployments
    .updateTable("arm_deployment")
    .set({ settle_sweep_active: true })
    .where("environment_id", "=", envId)
    .where("version", "=", 1)
    .execute();
  await first.deploy(tenantId, envId);
  const takeoverDue = (await waiting())[0]?.readyAt?.getTime();
  if (!takeoverDue) throw new Error("Missing takeover deadline.");
  expect(takeoverDue).toBeGreaterThan(due);
  await replacement.deploy(tenantId, envId);
  expect((await waiting())[0]?.readyAt?.getTime()).toBe(takeoverDue);
  expect((await closing()).succeeded_at).toEqual(succeeded);
  expect(fake.writes).toEqual([closingId]);
  await expect
    .poll(
      async () => {
        await replacement.deploy(tenantId, envId);
        return fake.writes;
      },
      { timeout: 14000, interval: 150 },
    )
    .toEqual([closingId, openingId]);
  await expect
    .poll(
      async () => {
        await replacement.deploy(tenantId, envId);
        return (await jobFor(envId)).status;
      },
      { timeout: 4000 },
    )
    .toBe("deployed");
  const opening = await deployments
    .selectFrom("arm_resource_write")
    .select("retry_started_at")
    .where("id", "=", "nsg:" + openingId)
    .where("version", "=", 1)
    .executeTakeFirstOrThrow();
  expect(opening.retry_started_at.getTime()).toBeGreaterThanOrEqual(
    takeoverDue,
  );
  expect(fake.writes).toEqual([closingId, openingId]);
}, 30000);

it("starts a plain subnet dependency after confirmation without a Settle time on restart", async () => {
  const owner = await armSession();
  const { id, request, worker, fake, subnet } = await onboard(owner, "Plain");
  expect((await post(app, owner, request)).statusCode).toBe(201);
  await worker.deploy(tenantId, id);
  const [closer] = fake.writes;
  if (!closer) throw new Error("Missing NSG write.");
  expect(
    await armWriteWaits(db, tenantId, id, 1, ["subnet:" + subnet]),
  ).toMatchObject([
    {
      dependencyId: "nsg:" + closer.toLowerCase(),
      dependencyStatus: "inflight",
      seconds: 0,
      wait: "succeeded",
      readyAt: null,
      crossings: [],
    },
  ]);
  const replacement = armDeploymentJobs(
    db,
    tenantId,
    deploymentAccess(),
    deploymentArm(fakeCredential, sharedReadBudget(db), fake.transport),
  );
  await expect
    .poll(
      async () => {
        await replacement.deploy(tenantId, id);
        return fake.writes;
      },
      { timeout: 5000 },
    )
    .toEqual([closer, subnet]);
  const writes = await deployments
    .selectFrom("arm_resource_write")
    .selectAll()
    .where("environment_id", "=", id)
    .orderBy("id")
    .execute();
  const [created, associated] = writes;
  if (!created?.confirmed_at || !associated?.retry_started_at)
    throw new Error("Missing association timestamps.");
  const elapsed =
    associated.retry_started_at.getTime() - created.confirmed_at.getTime();
  expect(elapsed).toBeGreaterThanOrEqual(0);
  expect(elapsed).toBeLessThan(10000);
}, 15000);

it("carries the confirmed Crossing predecessor into a superseding Version", async () => {
  const {
    owner,
    request,
    makeWorker,
    fake,
    closingId,
    openingId,
    closing,
    waiting,
  } = await crossingDeployment();
  expect((await post(app, owner, request)).statusCode).toBe(201);
  const worker = makeWorker();
  fake.control.completed = true;
  await worker.deploy(tenantId, envId);
  await expect
    .poll(
      async () => {
        await worker.deploy(tenantId, envId);
        return (await closing()).status;
      },
      { timeout: 4000 },
    )
    .toBe("confirmed");
  const [firstWait] = await waiting();
  if (!firstWait?.readyAt) throw new Error("Missing Crossing deadline.");
  const second = await edit(owner, "unused", "Disabled proposal", "create", {
    enabled: false,
    source: ["web"],
  });
  expect((await post(app, owner, second)).statusCode).toBe(201);
  await worker.deploy(tenantId, envId);
  expect(fake.writes).toEqual([closingId]);
  expect(
    await armWriteWaits(db, tenantId, envId, 2, ["nsg:" + openingId]),
  ).toMatchObject([
    {
      dependencyVersion: 1,
      dependencyId: "nsg:" + closingId,
      dependencyStatus: "confirmed",
      readyAt: firstWait.readyAt,
      wait: "settle",
      seconds: 10,
      crossings: [{ witness: { destinationPort: 22 } }],
    },
  ]);

  // A pre-020 planner only persisted this inherited deadline. Restore that
  // precise storage shape, then run the actual upgrade over the live plan.
  const { confirmed_at: oldConfirmation } = await closing();
  if (!oldConfirmation) throw new Error("Missing legacy confirmation.");
  const legacyDue = new Date(oldConfirmation.getTime() + 10000);
  await deployments
    .updateTable("arm_resource_write")
    .set({ dependencies: "[]", due_at: legacyDue })
    .where("id", "=", "nsg:" + openingId)
    .where("version", "=", 2)
    .execute();
  await db.schema
    .alterTable("arm_resource_write")
    .dropColumn("succeeded_at")
    .dropColumn("legacy_settle")
    .execute();
  await db.schema
    .alterTable("arm_deployment")
    .dropColumn("settle_from")
    .dropColumn("settle_sweep_active")
    .dropColumn("write_order_recorded")
    .dropColumn("write_order_cycle")
    .execute();
  await db
    .deleteFrom("kysely_migration")
    .where("name", "in", ["020-write-order", "020b-write-order-cycle"])
    .execute();
  await migrate(db);
  // A worker still running the previous binary can report a cycle after the
  // migration. Its RETURNING error is also what that worker sends to Audit.
  const legacyResult = await deployments
    .updateTable("arm_deployment")
    .set({ error: "Not orderable. hidden Zone and packet" })
    .where("environment_id", "=", envId)
    .where("version", "=", 1)
    .returning("error")
    .executeTakeFirstOrThrow();
  expect(legacyResult.error).toBe("Not orderable.");
  expect(
    await deployments
      .selectFrom("arm_deployment")
      .select(["error", "write_order_cycle"])
      .where("environment_id", "=", envId)
      .where("version", "=", 1)
      .executeTakeFirstOrThrow(),
  ).toEqual({ error: "Not orderable.", write_order_cycle: null });
  const legacyWaits = () =>
    armWriteWaits(db, tenantId, envId, 2, ["nsg:" + openingId]);
  expect(await legacyWaits()).toMatchObject([
    {
      dependencyId: null,
      dependencyVersion: null,
      dependencyStatus: "confirmed",
      seconds: 10,
      readyAt: legacyDue,
    },
  ]);
  const restarted = makeWorker();
  await restarted.deploy(tenantId, envId);
  expect((await legacyWaits())[0]?.readyAt?.getTime()).toBeGreaterThan(
    legacyDue.getTime(),
  );
  // A pre-020 opener can lose its original due_at when an intent is retried.
  // The restored predecessor deadline must still guard the inflight send.
  await deployments
    .updateTable("arm_resource_write")
    .set({
      status: "inflight",
      retry_started_at: new Date(),
      due_at: new Date(0),
    })
    .where("id", "=", "nsg:" + openingId)
    .where("version", "=", 2)
    .execute();
  await restarted.deploy(tenantId, envId);
  expect(await legacyWaits()).toMatchObject([
    { dependencyId: null, seconds: 10, dependencyStatus: "confirmed" },
  ]);
  expect(fake.writes).toEqual([closingId]);
}, 15000);

async function pinCrossingSettle(seconds: number, version = 1) {
  await db
    .$extendTables<{
      version_fact: {
        kind: string;
        id: string;
        first_version: number;
        value: string;
      };
    }>()
    .updateTable("version_fact")
    .set({ value: JSON.stringify(seconds) })
    .where("kind", "=", "setting")
    .where("id", "=", "settleSeconds")
    .where("first_version", "=", version)
    .execute();
}

it("checkpoints a synchronous PUT Succeeded before a delayed confirming GET", async () => {
  const {
    owner,
    request,
    makeWorker,
    fake,
    closing,
    closingId,
    openingId,
    waiting,
  } = await crossingDeployment();
  expect((await post(app, owner, request)).statusCode).toBe(201);
  await pinCrossingSettle(2);
  const worker = makeWorker();
  fake.control.synchronous = true;
  const previous = fake.resources.get(closingId);
  assert.isDefined(previous);
  await worker.deploy(tenantId, envId);
  const target = fake.resources.get(closingId);
  assert.isDefined(target);
  fake.resources.set(closingId, previous);
  const { succeeded_at: success, confirmed_at } = await closing();
  assert.instanceOf(success, Date);
  expect(confirmed_at).toBeNull();
  expect(await waiting()).toMatchObject([
    { dependencyStatus: "inflight", readyAt: null },
  ]);
  // Even after Settle expires, the GET must first confirm the target.
  await expect
    .poll(
      async () => {
        await worker.deploy(tenantId, envId);
        return Date.now() - success.getTime();
      },
      { timeout: 5000 },
    )
    .toBeGreaterThan(2100);
  expect((await closing()).confirmed_at).toBeNull();
  expect(fake.writes).toEqual([closingId]);
  fake.resources.set(closingId, target);
  await expect
    .poll(
      async () => {
        await worker.deploy(tenantId, envId);
        return (await jobFor(envId)).status;
      },
      { timeout: 5000 },
    )
    .toBe("deployed");
  const confirmed = (await closing()).confirmed_at;
  assert.instanceOf(confirmed, Date);
  const opener = await deployments
    .selectFrom("arm_resource_write")
    .select("retry_started_at")
    .where("id", "=", "nsg:" + openingId)
    .executeTakeFirstOrThrow();
  expect(opener.retry_started_at.getTime() - confirmed.getTime()).toBeLessThan(
    2000,
  );
  expect((await closing()).succeeded_at).toEqual(success);
  expect(fake.writes).toEqual([closingId, openingId]);
}, 15000);

it("rechecks Settle before resending an interrupted inflight opener", async () => {
  const { owner, request, makeWorker, fake, closingId, openingId, waiting } =
    await crossingDeployment();
  expect((await post(app, owner, request)).statusCode).toBe(201);
  await pinCrossingSettle(2);
  fake.control.synchronous = true;
  const transport = fake.transport.sendRequest.bind(fake.transport);
  const interruption = { triggered: false };
  fake.transport.sendRequest = async (req) => {
    if (
      !interruption.triggered &&
      req.method === "PUT" &&
      new URL(req.url).pathname === openingId
    ) {
      // The intent committed, but neither the send nor the outcome checkpoint
      // can finish. The next lease holder must recover this exact inflight row.
      await db.schema
        .alterTable("arm_resource_write")
        .renameTo("interrupted_fixture")
        .execute();
      interruption.triggered = true;
      throw new Error("Connection lost before delivery");
    }
    return transport(req);
  };
  const first = makeWorker();
  try {
    await expect
      .poll(
        async () => {
          try {
            await first.deploy(tenantId, envId);
          } catch (error) {
            if (!interruption.triggered) throw error;
            return (
              error instanceof Error &&
              error.message.includes("arm_resource_write")
            );
          }
          return false;
        },
        { timeout: 6000 },
      )
      .toBe(true);
  } finally {
    if (interruption.triggered)
      await db.schema
        .alterTable("interrupted_fixture")
        .renameTo("arm_resource_write")
        .execute();
  }
  expect(await jobFor(envId)).toMatchObject({ settle_sweep_active: true });
  expect(fake.writes).toEqual([closingId]);
  const replacement = makeWorker();
  await replacement.deploy(tenantId, envId);
  const [barrier] = await waiting();
  const due = barrier?.readyAt;
  assert.instanceOf(due, Date);
  await expect
    .poll(
      async () => {
        await replacement.deploy(tenantId, envId);
        return (await jobFor(envId)).status;
      },
      { timeout: 6000, interval: 100 },
    )
    .toBe("deployed");
  const entries = await db
    .selectFrom("audit_entry")
    .select("timestamp")
    .where("result", "=", "sending")
    .where("subject", "like", "%" + openingId)
    .orderBy("id")
    .execute();
  expect(entries).toHaveLength(2);
  assert.isDefined(entries[1]);
  expect(entries[1].timestamp.getTime()).toBeGreaterThanOrEqual(due.getTime());
  expect(fake.writes).toEqual([closingId, openingId]);
}, 20000);

it("carries an active recovery deadline past the confirmation window across superseding Versions", async () => {
  const {
    owner,
    request,
    makeWorker,
    fake,
    closing,
    closingId,
    openingId,
    waiting,
  } = await crossingDeployment();
  expect((await post(app, owner, request)).statusCode).toBe(201);
  await pinCrossingSettle(3);
  fake.control.synchronous = true;
  const first = makeWorker();
  await first.deploy(tenantId, envId);
  await expect
    .poll(
      async () => {
        await first.deploy(tenantId, envId);
        return (await closing()).status;
      },
      { timeout: 3000 },
    )
    .toBe("confirmed");
  const old = new Date(Date.now() - 60000);
  await deployments
    .updateTable("arm_resource_write")
    .set({ succeeded_at: old, confirmed_at: old })
    .where("version", "=", 1)
    .where("id", "=", "nsg:" + closingId)
    .execute();
  // The normal and private-endpoint confirmation windows have both elapsed.
  const replacement = makeWorker();
  await replacement.deploy(tenantId, envId);
  const due = (await waiting())[0]?.readyAt;
  assert.instanceOf(due, Date);
  const second = await edit(owner, "disabled", "Disabled proposal", "create", {
    enabled: false,
    source: ["web"],
  });
  expect((await post(app, owner, second)).statusCode).toBe(201);
  await pinCrossingSettle(1, 2);
  await replacement.deploy(tenantId, envId);
  expect(
    await armWriteWaits(db, tenantId, envId, 2, ["nsg:" + openingId]),
  ).toMatchObject([
    {
      dependencyVersion: 1,
      dependencyId: "nsg:" + closingId,
      seconds: 3,
      readyAt: due,
    },
  ]);
  expect(fake.writes).toEqual([closingId]);
  await expect
    .poll(
      async () => {
        await replacement.deploy(tenantId, envId);
        return (await jobFor(envId)).status;
      },
      { timeout: 7000, interval: 100 },
    )
    .toBe("deployed");
  const oldOpener = await deployments
    .selectFrom("arm_resource_write")
    .select("status")
    .where("version", "=", 1)
    .where("id", "=", "nsg:" + openingId)
    .executeTakeFirstOrThrow();
  expect(oldOpener.status).toBe("superseded");
  const opener = await deployments
    .selectFrom("arm_resource_write")
    .select("retry_started_at")
    .where("version", "=", 2)
    .where("id", "=", "nsg:" + openingId)
    .executeTakeFirstOrThrow();
  expect(opener.retry_started_at.getTime()).toBeGreaterThanOrEqual(
    due.getTime(),
  );
  expect(fake.writes).toEqual([closingId, openingId]);
}, 20000);

it("persists cross-Environment cycle evidence separately from the scoped Deployment error and audit reason", async () => {
  const peer = randomUUID();
  const {
    owner,
    request,
    makeWorker,
    fake,
    closingId,
    openingId,
    restoreBaseline,
  } = await crossingDeployment(true, peer);
  await readyPreview(owner);
  expect((await post(app, owner, request)).statusCode).toBe(201);
  await restoreBaseline();
  const worker = makeWorker();
  await worker.deploy(tenantId, envId);
  const job = await jobFor(envId);
  expect(job.status).toBe("failed");
  expect(job.write_order_cycle).toHaveLength(2);
  for (const [before, after, sourceZone, destinationZone, destinationPort] of [
    [closingId, openingId, "web", "api", 22],
    [openingId, closingId, "api", "web", 3389],
  ] as const) {
    expect(
      job.write_order_cycle?.find((edge) => edge.before === "nsg:" + before),
    ).toMatchObject({
      after: "nsg:" + after,
      crossings: [
        { sourceZone, destinationZone, witness: { destinationPort } },
      ],
    });
  }
  const records = await app.inject({
    url: "/api/audit-log?kind=failed&scope=environment:" + envId,
    cookies: owner,
  });
  expect(records.statusCode).toBe(200);
  expect(
    records
      .json<{ entries: AuditEntry[] }>()
      .entries.filter((e) => e.action === "armDeployment"),
  ).toMatchObject([
    { reason: "Not orderable.", scopes: ["environment:" + envId] },
  ]);
  expect(job.error).toBe("Not orderable.");
  expect(fake.writes).toEqual([]);
}, 20000);
