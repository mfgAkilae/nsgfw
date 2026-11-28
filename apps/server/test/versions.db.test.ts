import { randomUUID, randomBytes, createHash } from "node:crypto";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  openDatabase,
  migrate,
  replaceSession,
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
} from "@nsgfw/model";
import {
  createTranslationSnapshot,
  versionWriteState,
  engineVersion,
  type ManagedNsg,
  type DraftPreview,
} from "@nsgfw/engine";
import { buildAppServer } from "../src/http.js";
import type { RuleWorkspace } from "../../web/src/rule-api.js";
import type { ZoneProposal } from "@nsgfw/model/inventory";
import { onboardingFixture, vnetId } from "../../../e2e/onboarding-fixture.js";

// Version reads use committed database state. An external call is a test failure.
vi.mock("@nsgfw/azure", () => ({}));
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
const zone = zoneSchema.parse({
  id: "edge",
  name: "Edge",
  environmentId: envId,
  vnetId: "vnet-a",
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
async function edit(
  cookies: Cookies,
  id: string,
  name: string,
  verb: "create" | "edit",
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
      },
    },
  });
  expect(response.statusCode).toBe(200);
  const result = response.json<RuleWorkspace>();
  if (!result.changeSet) throw new Error("Missing draft");
  await expect
    .poll(
      async () =>
        (
          await app.inject({ url: "/api/change-sets/current/preview", cookies })
        ).json<{ summary: { status: string } | null }>().summary?.status,
      { timeout: 10000 },
    )
    .toBe("ready");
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
    blue = vnetId + "/subnets/blue",
    green = vnetId + "/subnets/green";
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
    (await historical(2)).vnets?.filter((v) => v.id === vnetId),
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
      scopes: ["environment:" + envId, "vnet:vnet-a", "zone:edge"],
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
const publishHistory = async (owner: Cookies, description: string) => {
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
  const exported = async (v: number) => {
    const response = await app.inject({
      url: "/api/versions/" + String(v) + "/export",
      cookies: owner,
    });
    expect(response.statusCode).toBe(200);
    return response;
  };
  const restored = await exported(2);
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
  expect((await history("2/revert", 2, [])).statusCode).toBe(201);
  expect((await workspace(owner)).zones).toHaveLength(1);
  await publishHistory(owner, "Undo Rule only");
  expect((await history("2/revert", 3, [zone.id])).statusCode).toBe(201);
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
  expect(summary.history).toEqual({ action: "revert", version: 2 });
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
  expect((await exported(2)).body).toBe(restored.body);
  expect((await exported(4)).json<{ zones: unknown[] }>().zones).toEqual([]);
  expect(
    (await scopedAudit()).filter(
      (e) => e.action === "revertCommit" && e.setId === summary.setId,
    ),
  ).toMatchObject([
    {
      actorId: "zone-history",
      subject: "V2 on V3",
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
    .where("version", "=", 4)
    .executeTakeFirstOrThrow();
  expect(retired.inventory).toEqual(adopted);
  expect(retired.nsgs).toHaveLength(1);
  const nsg = retired.nsgs[0];
  expect(nsg).toMatchObject({
    managedNsgId: zone.managedNsgId,
    retiredSubnet: { id: zone.subnetId },
  });
  if (!nsg) throw new Error("Missing Retired NSG");
  expect([...nsg.inbound, ...nsg.outbound].map((r) => r.origin)).toEqual([
    { kind: "system", element: "platformException" },
    { kind: "system", element: "denyAll" },
    { kind: "system", element: "denyAll" },
  ]);
  expect((await history("4/revert", 4, [zone.id])).statusCode).toBe(201);
  await publishHistory(owner, "Onboard the Retired NSG again");
  expect((await workspace(owner)).zones).toMatchObject([
    { id: zone.id, prefixes: ["10.0.2.0/24"] },
  ]);
}, 30000);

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
