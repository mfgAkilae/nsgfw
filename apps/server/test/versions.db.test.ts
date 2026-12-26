import { recoveryProbe } from "../../../scripts/test-recovery-probe.ts";
import { splitRoleGrants } from "../../../scripts/split-role-grants.ts";
import { terraformGitFixture } from "./terraform-git-fixture.js";
import { terraformGithubJobs } from "../src/terraform-github.js";
import { withDriftRoles } from "./drift-resolution-roles.js";
import { buildAppServer } from "../src/http.js";
import { createServer } from "node:http";
import { commitPrecheck } from "../src/deployment-precheck.js";
import { Worker } from "node:worker_threads";
import { EventEmitter, once } from "node:events";
import type { ArmWrite, DeploymentPrecheck } from "@nsgfw/db";
import { randomUUID, createHash } from "node:crypto";
import { sql } from "kysely";
import { assert, expect, it, onTestFinished, vi } from "vitest";
import {
  approvalLevel,
  checkRecovery,
  runRuleExpiry,
  migrate,
  requestOverwrite,
  startInstanceWorker,
  migrateJobQueue,
  openDatabase,
  type ApprovalLevel,
  sharedReadBudget,
  armWriteWaits,
  historyDraft,
  type AuditEntry,
  saveNetworkRead,
  type CommitRequest,
  type VersionHeader,
  waivedPolicyKeys,
} from "@nsgfw/db";
import {
  ruleBaseSchema,
  anyAddress,
  anyService,
  type ToolPath,
  type Rule,
} from "@nsgfw/model";
import {
  armSecurityRules,
  evaluateFlow,
  createTranslationSnapshot,
  versionWriteState,
  engineVersion,
  azureDefaults,
  type EvaluationRow,
  type ManagedNsg,
  type WriteEdge,
  type DraftPreview,
} from "@nsgfw/engine";
import {
  expiryAccessFixture,
  revokeExpiryAccess,
} from "../../../packages/db/test/expiry-access-fixture.js";
import { policyPrecheck, policyGate } from "../src/policy-precheck.js";
import { armDeploymentJobs } from "../src/arm-deployment.js";
import {
  armDifferences,
  azureEnvironmentAccess,
  azureRead,
  deploymentArm,
  type EnvironmentAccess,
} from "@nsgfw/azure";
import {
  deploymentFixture,
  loopbackReadTransport,
} from "../../../packages/azure/test/deployment-fixture.js";
import { fakeCredential } from "../../../packages/azure/test/inventory-fixture.js";
import { seedDeploymentView } from "../../../packages/db/test/deployment-view-fixture.js";
import type {
  DeploymentBadge,
  DeploymentDetail,
  DeploymentEnvironment,
  DeploymentSummary,
} from "@nsgfw/model/deployments";
import type { RuleWorkspace } from "../../web/src/rule-api.js";
import {
  AzureReadDeferred,
  type ZoneOverview,
  type ZoneProposal,
} from "@nsgfw/model/inventory";
import {
  importFixture,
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
// The Terraform step tells a foreign branch from other errors of its publication.
vi.mock("@nsgfw/git", () => ({ ForeignBranch: class extends Error {} }));

import {
  address,
  approvalKey,
  root,
  schema,
  base,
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
  vnetId,
  subscriptionId,
  readyPreview,
  addSecondZone,
  workspace,
  allowCommit,
  previousPublisher,
  previous031Module,
  attemptIncompleteOnboarding,
  deploymentWorkerTest,
  options,
  restartServer,
  type Cookies,
  addOnboardingMembership,
} from "./publication-fixture.js";
const ownerGroup = randomUUID(),
  editorId = randomUUID();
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
it("scopes Deployment cards, history, ordered writes, errors and Version badges to the reader", async () => {
  const { second, idle } = await seedDeploymentView(
    db,
    tenantId,
    envId,
    zone.id,
    zone.vnetId,
  );
  const foreign = randomUUID();
  const example = await db
    .selectFrom("environment")
    .selectAll()
    .where("id", "=", envId)
    .executeTakeFirstOrThrow();
  await db
    .insertInto("environment")
    .values({
      ...example,
      scope: JSON.stringify(example.scope),
      id: foreign,
      name: "Foreign",
      tenant_id: randomUUID(),
    })
    .execute();
  const admin = await session(randomUUID()),
    person = randomUUID(),
    viewer = await session(person, false);
  const path = (env: string) => "/api/deployments/" + env + "/1";
  const get = (url: string, cookies: Cookies) => app.inject({ url, cookies });
  const detail = async (env: string, cookies: Cookies) =>
    (await get(path(env), cookies)).json<DeploymentDetail>();
  const badges = async (cookies: Cookies) =>
    (await get("/api/versions", cookies)).json<
      { number: number; deployments: DeploymentBadge[] }[]
    >()[0]?.deployments;
  async function assign(scope: string, remove = false) {
    const result = await app.inject({
      method: remove ? "DELETE" : "PUT",
      url: "/api/access/assignments",
      headers: { origin },
      cookies: admin,
      payload: {
        scope,
        kind: "user",
        principalId: person,
        ...(!remove && { role: "viewer" }),
      },
    });
    expect(result.statusCode).toBe(204);
  }
  for (const url of [
    "/api/deployments/overview",
    "/api/deployments",
    path(envId),
  ]) {
    expect((await app.inject({ url })).statusCode).toBe(401);
    expect((await get(url, viewer)).statusCode).toBe(403);
  }
  const cards = (await get("/api/deployments/overview", admin)).json<
    DeploymentEnvironment[]
  >();
  expect(cards.map((e) => e.environmentId).sort()).toEqual(
    [envId, idle, second].sort(),
  );
  expect(cards.find((e) => e.environmentId === idle)?.latest).toBeNull();
  expect(cards.find((e) => e.environmentId === envId)?.latest).toMatchObject({
    status: "failed",
    totalWrites: 2,
    confirmedWrites: 1,
  });
  const jobs = (await get("/api/deployments", admin)).json<
    DeploymentSummary[]
  >();
  expect(jobs).toHaveLength(2);
  expect(await detail(envId, admin)).toMatchObject({
    status: "failed",
    error: "ARM HTTP 403",
    writes: [
      {
        resourceId: "app-nsg",
        status: "confirmed",
        dependencies: [
          {
            resourceId: "west-nsg",
            environmentId: second,
            status: "confirmed",
            seconds: 10,
          },
        ],
      },
      {
        resourceId: "app-subnet",
        status: "failed",
        error: "ARM HTTP 403",
        attempts: 2,
        dependencies: [{ id: "nsg:app", seconds: 0 }],
      },
    ],
  });
  expect(await badges(admin)).toEqual([
    { environmentId: envId, environmentName: "Versions", status: "failed" },
    { environmentId: second, environmentName: "West", status: "deployed" },
  ]);
  expect((await get(path(foreign), admin)).statusCode).toBe(404);
  expect((await get(path(idle), admin)).statusCode).toBe(404);
  expect((await get(path("bad"), admin)).statusCode).toBe(400);
  expect(
    (await get("/api/deployments/" + envId + "/-1", admin)).statusCode,
  ).toBe(400);
  for (const scope of [
    "environment:" + envId,
    "subscription:" + subscriptionId,
    "vnet:" + vnetId,
    "zone:" + zone.id,
  ]) {
    await assign(scope);
    const entire = scope.startsWith("environment:");
    const view = await detail(envId, viewer);
    expect(view.error).toBe(entire ? "ARM HTTP 403" : null);
    expect(view.totalWrites).toBe(entire ? 2 : 1);
    expect(view.writes.map((w) => w.resourceId)).toEqual(
      entire ? ["app-nsg", "app-subnet"] : ["app-nsg"],
    );
    expect(view.writes[0]?.dependencies).toEqual([
      {
        id: null,
        resourceId: null,
        environmentId: null,
        status: null,
        seconds: 10,
      },
    ]);
    const overview = (await get("/api/deployments/overview", viewer)).json<
      DeploymentEnvironment[]
    >();
    expect(overview).toHaveLength(1);
    expect(overview[0]?.latest).toMatchObject({
      environmentId: envId,
      totalWrites: view.totalWrites,
      confirmedWrites: 1,
      error: view.error,
    });
    expect(
      (await get("/api/deployments", viewer)).json<DeploymentSummary[]>(),
    ).toMatchObject([{ environmentId: envId, totalWrites: view.totalWrites }]);
    expect(await badges(viewer)).toEqual([
      { environmentId: envId, environmentName: "Versions", status: "failed" },
    ]);
    expect((await get(path(second), viewer)).statusCode).toBe(404);
    await assign(scope, true);
  }
  expect((await get(path(envId), viewer)).statusCode).toBe(403);
  await assign("environment:" + envId);
  const cycle =
    "Not orderable. west-private → east-private (10.1.0.1 → 10.2.0.1, Tcp/443)";
  await sql`update arm_deployment set error=${cycle} where environment_id=${envId} and version=1`.execute(
    db,
  );
  for (const url of [
    path(envId),
    "/api/deployments",
    "/api/deployments/overview",
  ]) {
    const scoped = await get(url, viewer);
    expect(scoped.statusCode).toBe(200);
    expect(scoped.body).toContain("Not orderable.");
    expect(scoped.body).not.toContain("west-private");
    const legacyForAdmin = await get(url, admin);
    expect(legacyForAdmin.body).toContain("Not orderable.");
    expect(legacyForAdmin.body).not.toContain("west-private");
  }
});

it("reads only the selected Zone's committed NSG rules and global Rule numbers as a scoped Viewer", async () => {
  const owner = await session("publisher"),
    readerId = randomUUID(),
    viewer = await session(readerId, false);
  const get = (id: string, cookies?: Cookies) =>
    app.inject({
      url: "/api/zones/" + id + "/rules",
      ...(cookies && { cookies }),
    });
  expect((await get(zone.id, undefined)).statusCode).toBe(401);
  expect((await get(zone.id, viewer)).statusCode).toBe(403);
  const grant = await app.inject({
    method: "PUT",
    url: "/api/access/assignments",
    cookies: owner,
    headers: { origin },
    payload: {
      scope: "zone:" + zone.id,
      principalId: readerId,
      kind: "user",
      role: "viewer",
    },
  });
  expect(grant.statusCode).toBe(204);
  const legacy = (await get(zone.id, viewer)).json<{
    version: number;
    directions: { inbound: EvaluationRow[] };
  }>();
  expect(legacy.version).toBe(0);
  expect(legacy.directions.inbound.map((row) => row.name)).toContain(
    "nsgfw-platform-lb",
  );
  await allowCommit(owner);
  const peer = await onboard(owner, "Peer");
  const staged = await workspace(owner);
  const peerZone = staged.zones.find((z) => z.subnetId === peer.subnet);
  if (!peerZone) throw new Error("Missing peer Zone");
  await edit(
    owner,
    "hidden-peer",
    "Peer only",
    "create",
    { source: [peerZone.id], destination: [peerZone.id] },
    false,
  );
  await edit(
    owner,
    "visible",
    "Edge only",
    "create",
    {
      source: [zone.id],
      destination: [zone.id],
    },
    false,
  );
  const crossing = await edit(owner, "crossing", "Edge to peer", "create", {
    source: [zone.id],
    destination: [peerZone.id],
  });
  expect((await post(app, owner, crossing)).statusCode).toBe(201);
  const snapshot = onboardingFixture();
  const [sample] = snapshot.subnets;
  if (!sample) throw new Error("Missing fixture subnet");
  const observed = {
    ...sample,
    id: zone.subnetId.toUpperCase(),
    name: "current subnet",
    vnetId: zone.vnetId,
  };
  await addOnboardingMembership();
  await saveNetworkRead(db, envId, 1, { ...snapshot, subnets: [observed] });
  const overview = () => app.inject({ url: "/api/zones", cookies: viewer });
  expect((await overview()).json()).toEqual([
    expect.objectContaining({
      environmentId: envId,
      subnets: [
        expect.objectContaining({ zoneId: zone.id, name: observed.name }),
      ],
    }),
  ]);
  await saveNetworkRead(db, envId, 1, { ...snapshot, subnets: [] });
  expect((await overview()).json()).toEqual([
    expect.objectContaining({
      environmentId: envId,
      status: "complete",
      subnets: [
        expect.objectContaining({
          zoneId: zone.id,
          zoneName: zone.name,
          id: zone.subnetId,
          prefixes: zone.prefixes,
        }),
      ],
    }),
  ]);
  const response = await get(zone.id, viewer);
  expect(response.json()).toMatchObject({
    exceptions: { gateway: false, unfilteredEndpoints: false },
  });
  expect(response.statusCode).toBe(200);
  expect(response.headers["cache-control"]).toBe("no-store");
  const detail = response.json<{
    version: number;
    rules: { number: number; id: string; name: string }[];
    directions: Record<"inbound" | "outbound", EvaluationRow[]>;
  }>();
  expect(detail.version).toBe(1);
  expect(detail.rules).toEqual([
    { id: "visible", name: "Edge only", number: 2 },
    { id: "crossing", name: "Edge to peer", number: 3 },
  ]);
  const committed = (
    await app.inject({ url: "/api/versions/1/export", cookies: owner })
  ).json<{ generatedNsgs: ManagedNsg[] }>();
  const nsg = committed.generatedNsgs.find((n) => n.zoneId === zone.id);
  if (!nsg) throw new Error("Missing committed NSG");
  for (const d of ["inbound", "outbound"] as const) {
    expect(detail.directions[d]).toEqual(
      [...nsg[d], ...azureDefaults[d]].sort((a, b) => a.priority - b.priority),
    );
    expect(detail.directions[d]).toContainEqual(
      expect.objectContaining({ origin: { kind: "rule", ruleId: "visible" } }),
    );
  }
  const crossingOrigin = { kind: "rule", ruleId: "crossing" };
  expect(detail.directions.inbound.map((row) => row.origin)).not.toContainEqual(
    crossingOrigin,
  );
  expect(detail.directions.outbound.map((row) => row.origin)).toContainEqual(
    crossingOrigin,
  );
  expect(response.payload).not.toContain("hidden-peer");
  expect(response.payload).not.toContain("Peer only");
  const denied = await get(peerZone.id, viewer);
  expect(denied.statusCode).toBe(404);
  expect(denied.payload).toBe((await get("absent", viewer)).payload);
}, 30000);
it("reads Gateway and private endpoint exceptions from the published Version after the subnet disappears", async () => {
  const owner = await session("posture-publisher");
  const pinned = {
    ...inventory,
    applicationGatewayV2SubnetIds: [zone.subnetId.toUpperCase()],
    privateEndpointSubnetIds: [zone.subnetId.toUpperCase()],
    subnets: [
      {
        id: zone.subnetId,
        vnetId,
        prefixes: zone.prefixes,
        region: "westindia",
        privateEndpointNetworkPolicies: "Enabled" as const,
      },
    ],
  };
  const initial = createTranslationSnapshot(base, pinned);
  await db
    .updateTable("legacy_version_translation")
    .where("version", "=", 0)
    .set({
      inventory: JSON.stringify(pinned),
      nsgs: JSON.stringify(initial.nsgs),
      usage: JSON.stringify(initial.usage),
    })
    .execute();
  await allowCommit(owner);
  const request = await edit(owner, "new", "Publish Version", "create");
  expect((await post(app, owner, request)).statusCode).toBe(201);
  await addOnboardingMembership();
  await saveNetworkRead(db, envId, 1, { ...onboardingFixture(), subnets: [] });
  const response = await app.inject({
    url: "/api/zones/" + zone.id + "/rules",
    cookies: owner,
  });
  expect(response.json()).toMatchObject({
    version: 1,
    zone: { settings: { egressPosture: "strict" } },
    exceptions: { gateway: true, unfilteredEndpoints: true },
  });
  const { directions } = response.json<{
    directions: { outbound: EvaluationRow[] };
  }>();
  expect(
    directions.outbound.some(
      (row) => row.access === "deny" && row.origin.kind !== "azureDefault",
    ),
  ).toBe(false);
});
it("reads recorded posture and Azure defaults in evaluation order, including Versions without a translation", async () => {
  const owner = await session("posture-reader");
  const dualStack = {
    ...zone,
    prefixes: [...zone.prefixes, "2001:db8::/64"],
    settings: {
      ...zone.settings,
      egressPosture: "destination-enforced" as const,
      inheritedDefaults: {
        inboundFromVirtualNetwork: true,
        outboundToVirtualNetwork: true,
        outboundToInternet: true,
      },
    },
  };
  const translated = createTranslationSnapshot(
    { ...base, zones: [dualStack] },
    {
      ...inventory,
      subnets: [{ id: zone.subnetId, vnetId, prefixes: dualStack.prefixes }],
    },
  );
  await db
    .updateTable("rule_base_value")
    .set({ value: JSON.stringify(dualStack) })
    .where("kind", "=", "zone")
    .where("id", "=", zone.id)
    .execute();
  await db
    .updateTable("legacy_version_translation")
    .set({ nsgs: JSON.stringify(translated.nsgs) })
    .where("version", "=", 0)
    .execute();
  const read = () =>
    app.inject({ url: "/api/zones/" + zone.id + "/rules", cookies: owner });
  const { directions } = (await read()).json<{
    directions: Record<"inbound" | "outbound", EvaluationRow[]>;
  }>();
  expect(directions.inbound.map((r) => r.priority)).toEqual([
    100, 101, 4080, 4081, 4090, 4096, 65000, 65001, 65500,
  ]);
  expect(directions.outbound.map((r) => r.priority)).toEqual([
    4080, 4081, 4090, 4091, 4094, 4095, 4096, 65000, 65001, 65500,
  ]);
  await db
    .updateTable("legacy_version_translation")
    .set({
      inventory: JSON.stringify({
        applicationGatewayV2SubnetIds: [],
        privateEndpointSubnetIds: [zone.subnetId],
      }),
    })
    .where("version", "=", 0)
    .execute();
  expect((await read()).json()).toMatchObject({
    exceptions: { gateway: false, unfilteredEndpoints: null },
  });
  await db
    .deleteFrom("legacy_version_translation")
    .where("version", "=", 0)
    .execute();
  expect((await read()).json()).toMatchObject({
    version: 0,
    directions: null,
    exceptions: { gateway: null, unfilteredEndpoints: null },
    rules: [],
  });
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
    generatedNsgs: [
      expect.objectContaining({ managedNsgId: zone.managedNsgId }),
    ],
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
      deploymentToolPaths: options.paths,
      additionalToolPaths: [],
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
    environmentSettings: [
      {
        id: envId,
        name: "Versions",
        scope: { kind: "subscriptions", subscriptionIds: [] },
        deploymentMode: "ARM",
        nsgPattern: "safe",
        asgPattern: "asg-{object}-{vnet}",
        resourceGroupPattern: "test",
        driftPollMinutes: 5,
        hitsWindowDays: 30,
        flushConnection: false,
        automaticOverwrite: false,
      },
    ],
    generatedNsgs: document.generatedNsgs,
  });
  expect(v1.body).not.toContain(owner["__Host-nsgfw-session"]);
  expect(v1.body).not.toContain("fixture-only-identity-credential");
  expect(v1.body).not.toContain(one.token);
  expect((await approval("four-eyes")).statusCode).toBe(204);
  expect((await download(1, replica)).body).toBe(v1.body);
  expect((await approval("none")).statusCode).toBe(204);
  const editedSettings = {
    accessContact: "Network desk",
    settleSeconds: 21,
    privateEndpointSettleSeconds: 55,
    fanOutThreshold: 24,
    managementPorts: [{ protocol: "udp", port: 1194 }],
    alertChannel: {
      kind: "webhook",
      format: "teams",
      secretName: "alert-endpoint",
    },
  };
  const patchSettings = (url: string, payload: object) =>
    app.inject({
      method: "PATCH",
      url,
      cookies: owner,
      headers: { origin },
      payload,
    });
  expect(
    (
      await patchSettings("/api/instance/settings", {
        alertChannel: {
          ...editedSettings.alertChannel,
          url: "https://forbidden.example/secret",
        },
      })
    ).statusCode,
  ).toBe(400);
  expect(
    (await patchSettings("/api/instance/settings", editedSettings)).statusCode,
  ).toBe(204);
  expect(
    (
      await patchSettings("/api/environments/" + envId + "/settings", {
        automaticOverwrite: true,
        hitsWindowDays: 14,
        flushConnection: true,
      })
    ).statusCode,
  ).toBe(204);
  const two = await edit(owner, "r-a", "Second policy", "edit");
  expect((await post(replica, owner, two)).statusCode).toBe(201);
  expect((await download(2)).json()).toMatchObject({
    version: 2,
    instanceSettings: editedSettings,
    environmentSettings: [
      expect.objectContaining({
        id: envId,
        automaticOverwrite: true,
        hitsWindowDays: 14,
        flushConnection: true,
      }),
    ],
    rules: [{ name: "Second policy" }],
  });
  expect((await download(1)).body).toBe(v1.body);
  expect((await download(0)).body).toBe(genesis.body);

  // A legacy writer recorded private metadata on both sides of the public edit.
  await sql`update version_fact set value=jsonb_set(value,'{scope,legacyToken}',to_jsonb('private-scope-fixture'::text))
    where kind='environmentSetting' and id=${envId}`.execute(db);
  const compared = await get("/api/versions/compare?from=1&to=2", owner);
  expect(compared.statusCode).toBe(200);
  expect(compared.body).not.toContain("private-scope-fixture");
  expect(compared.json()).toMatchObject({
    changes: expect.arrayContaining([
      expect.objectContaining({
        kind: "environmentSetting",
        id: envId,
        before: expect.objectContaining({ hitsWindowDays: 30 }) as unknown,
        after: expect.objectContaining({ hitsWindowDays: 14 }) as unknown,
      }),
    ]) as unknown,
  });
  expect((await download(1)).body).toBe(v1.body);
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
        id: "additionalToolPaths",
        first_version: 0,
        value: JSON.stringify([
          {
            ...expiryPath,
            token: secret,
            source: { ...expiryPath.source, token: secret },
          },
        ]),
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
  ).toEqual({ alertChannel: webhook, additionalToolPaths: [expiryPath] });
  expect(response.body).not.toContain(secret);
});

it("onboards from authoritative inventory, revises changed pins, and preserves the approved subnet through later Versions", async () => {
  const owner = await session("zone-author"),
    other = await session("other-zone-author");
  const observed = onboardingFixture(),
    blue = onboardingVnetId + "/subnets/blue",
    green = onboardingVnetId + "/subnets/green";
  const gateway = observed.subnets.find((s) => s.id === green);
  if (!gateway) throw new Error("Missing gateway subnet");
  observed.subnets = observed.subnets.filter((s) => s.id !== green);
  const observe = () => saveNetworkRead(db, envId, 1, observed);
  await expect(observe()).rejects.toThrow(
    "Ambiguous or out-of-scope inventory observation",
  );
  await addOnboardingMembership();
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
    // Current Preview reads the Audit log for the latest Review decision.
    // Inspect the stored revision directly while the Audit table is unavailable.
    const stored = await db
      .selectFrom("change_set")
      .select("revision")
      .where("id", "=", first.setId)
      .executeTakeFirstOrThrow();
    expect(stored.revision).toBe(first.revision);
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
  observed.subnets.push({ ...gateway, applicationGatewayV2: true });
  await observe();
  const second = await send(
    payload(
      green,
      (await propose(green)).json<ZoneProposal>(),
      "Next zone",
      false,
    ),
  );
  expect(second.statusCode, second.body).toBe(200);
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
  await addOnboardingMembership();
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
  const publication = {
    setId: active.id,
    revision: active.revision,
    token: draft.token,
  };
  await expect(attemptIncompleteOnboarding(publication, 1)).rejects.toThrow(
    "Commit requires inventory Adopt support",
  );
  await expect(
    attemptIncompleteOnboarding(publication, 1, undefined, true),
  ).rejects.toThrow("Onboarding requires a writer handover aware publisher");
  await expect(
    attemptIncompleteOnboarding(publication, 1, "0".repeat(64), true),
  ).rejects.toThrow("Onboarding requires a writer handover aware publisher");
  expect(
    await db.selectFrom("rule_base_version").select("number").execute(),
  ).toEqual([{ number: 0 }]);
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
    reason: "staleRevision",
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
  await addSecondZone(otherId);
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
  // Simulate an older worker's ready artifact omitting the private candidate.
  await sql`update change_set_preview set result=jsonb_set(result,'{preview,affectedZoneIds}',${JSON.stringify([zone.id])}::jsonb)
    where set_id=${request.setId} and revision=${request.revision}`.execute(db);
  expect((await current()).missingEditorScopes).toEqual([]);
  const denied = await post(app, editor, request);
  expect(denied.statusCode).toBe(403);
  expect(denied.json()).toEqual({ reason: "editorRequired", scopes: missing });
  expect((await setGrant(vnetScope, "editor")).statusCode).toBe(204);
  const refresh = await post(app, editor, request);
  expect(refresh.statusCode).toBe(409);
  expect(refresh.json()).toEqual({ reason: "previewChanged" });
  await readyPreview(editor);
  const refreshed = await current();
  expect(
    (
      await post(app, editor, {
        ...request,
        revision: refreshed.revision,
        token: refreshed.token,
      })
    ).statusCode,
  ).toBe(201);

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
    reason: "staleRevision",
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
  // An ARM worker owns the publication lock. Its confirmed state changes
  // after the Commit worker materialized the reviewed revision.
  const { response } = await db.transaction().execute(async (trx) => {
    await sql`select pg_advisory_xact_lock(1314080582,69)`.execute(trx);
    const response = post(app, owner, first).then((r) => r.json<unknown>());
    await expect
      .poll(
        async () =>
          (
            await sql<{ waiting: boolean }>`select exists(
      select 1 from pg_locks where locktype='advisory' and not granted
        and database=(select oid from pg_database where datname=current_database())
        and classid=1314080582 and objid=69) as waiting`.execute(trx)
          ).rows[0]?.waiting,
        { interval: 20, timeout: 10000 },
      )
      .toBe(true);
    await trx
      .deleteFrom("deployed_state")
      .where("kind", "=", "subnet")
      .execute();
    return { response };
  });
  expect(await response).toEqual({ reason: "previewChanged" });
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

const expiryPath = {
  source: { address: "10.0.0.17", managedNsgId: zone.managedNsgId },
  destination: { address: "203.0.113.19" },
  protocol: "tcp",
  port: 443,
} as const;
const expirySettings = {
  tenantId,
  publicOrigin: origin,
  accessContact: options.accessContact,
  paths: [expiryPath],
};
async function policy(cookies: Cookies, level: ApprovalLevel) {
  expect(
    (
      await app.inject({
        url: "/api/instance/approval",
        method: "PUT",
        headers: { origin },
        cookies,
        payload: { level },
      })
    ).statusCode,
  ).toBe(204);
}
const sweep = (day: string, paths = expirySettings.paths) =>
  runRuleExpiry(db, { ...expirySettings, paths }, new Date(day + "T00:00:00Z"));
async function report(cookies: Cookies) {
  const response = await app.inject({
    url: "/api/instance/rule-expiry",
    cookies,
  });
  expect(response.statusCode).toBe(200);
  return response.json<{
    notices: { kind: string; audience: string; recipientId: string }[];
    prepared: { setId: string; ruleId: string; proposedRule: Rule }[];
  }>();
}

it.each(["none", "approver", "four-eyes"] as const)(
  "disables only a safe expired allow at %s and snapshots the effective level",
  async (level) => {
    const human = await session("admin");
    await policy(human, "none");
    const request = await edit(
      human,
      "inbound",
      "Temporary inbound",
      "create",
      {
        source: [anyAddress.id],
        destination: [zone.id],
        action: "allow",
        owner: { kind: "group", id: ownerGroup },
        expiryDate: "2099-03-15",
      },
    );
    expect((await post(app, human, request)).statusCode).toBe(201);
    await policy(human, level);
    await sweep("2099-02-28");
    expect((await report(human)).notices).toEqual([]);
    if (level !== "approver")
      await Promise.all([sweep("2099-03-01"), sweep("2099-03-01")]);
    await sweep("2099-03-10");
    expect((await report(human)).notices).toEqual([
      expect.objectContaining({
        kind: "upcoming",
        audience: "group",
        recipientId: ownerGroup,
      }),
      expect.objectContaining({
        kind: "upcoming",
        audience: "zoneEditors",
        recipientId: zone.id,
      }),
    ]);
    const member = await session("group-owner", false),
      editor = await session(editorId, false);
    await expiryAccessFixture(db, tenantId, envId, ownerGroup, editorId);
    for (const [cookies, expected] of [
      [member, 1],
      [editor, 1],
      [await session("viewer", false), 0],
    ] as const) {
      const inbox = await app.inject({
        url: "/api/me/rule-expiry?editorZoneIds=edge",
        cookies,
      });
      expect(inbox.statusCode).toBe(200);
      expect(inbox.json<unknown[]>()).toHaveLength(expected);
    }
    await revokeExpiryAccess(db, tenantId, editorId);
    for (const cookies of [member, editor]) {
      expect(
        (await app.inject({ url: "/api/me/rule-expiry", cookies })).json<
          unknown[]
        >(),
      ).toEqual([]);
    }
    const expired = await session(editorId, false);
    await db
      .updateTable("auth_session")
      .set({ expires_at: new Date(0) })
      .where(
        "session_hash",
        "=",
        createHash("sha256")
          .update(expired["__Host-nsgfw-session"])
          .digest("base64url"),
      )
      .execute();
    expect(
      (await app.inject({ url: "/api/me/rule-expiry", cookies: expired }))
        .statusCode,
    ).toBe(401);
    if (level === "approver") {
      await runRuleExpiry(
        db,
        { ...expirySettings, tenantId: randomUUID() },
        new Date("2099-03-15"),
      );
      await sweep("2099-03-15", []);
      expect((await report(human)).notices).toContainEqual(
        expect.objectContaining({ kind: "held", reason: "missingToolPaths" }),
      );
    }
    await Promise.all([sweep("2099-03-16"), sweep("2099-03-16")]);
    const versions = (
      await app.inject({ url: "/api/versions", cookies: human })
    ).json<VersionHeader[]>();
    expect(versions.map((v) => v.number)).toEqual([2, 1, 0]);
    expect(versions[0]).toMatchObject({
      actorId: "tool:rule-expiry",
      actor: "Rule expiry",
    });
    const changes = (
      await app.inject({
        url: "/api/versions/compare?from=1&to=2",
        cookies: human,
      })
    ).json<{ changes: unknown[] }>();
    expect(changes.changes).toContainEqual(
      expect.objectContaining({
        kind: "rule",
        id: "inbound",
        before: expect.objectContaining({ enabled: true }) as unknown,
        after: expect.objectContaining({ enabled: false }) as unknown,
      }),
    );
    if (level !== "none")
      expect(changes.changes).toContainEqual(
        expect.objectContaining({
          kind: "setting",
          id: "approvalLevel",
          after: level,
        }),
      );
  },
  20000,
);

it("records current Instance and Environment settings on automatic expiry and preserves older facts", async () => {
  const admin = await session("admin");
  await policy(admin, "none");
  // A newer or legacy writer owns these intervals. Neither publication can reconstruct them.
  await sql`insert into version_fact(kind,id,value,first_version) values
    ('setting','legacyDisplayMode','"quiet"',0), ('legacyInventory','fixture','{"count":2}',0)`.execute(
    db,
  );
  const additionalPath = { ...expiryPath, port: 443 };
  expect((await putPaths(admin, 0, [additionalPath])).statusCode).toBe(200);
  const request = await edit(
    admin,
    "temporary",
    "Temporary inbound",
    "create",
    {
      source: [anyAddress.id],
      destination: [zone.id],
      action: "allow",
      expiryDate: "2099-03-15",
    },
  );
  expect((await post(app, admin, request)).statusCode).toBe(201);
  const download = async (number: number) => {
    const response = await app.inject({
      url: "/api/versions/" + String(number) + "/export",
      cookies: admin,
    });
    expect(response.statusCode).toBe(200);
    return response;
  };
  const original = await download(1);
  expect(original.json()).toMatchObject({
    instanceSettings: {
      settleSeconds: 10,
      deploymentToolPaths: options.paths,
      additionalToolPaths: [additionalPath],
      accessContact: options.accessContact,
      publicOrigin: origin,
    },
    environmentSettings: [{ id: envId, hitsWindowDays: 30 }],
  });
  const patch = (url: string, payload: object) =>
    app.inject({
      url,
      method: "PATCH",
      cookies: admin,
      headers: { origin },
      payload,
    });
  expect(
    (
      await patch("/api/instance/settings", {
        settleSeconds: 18,
        accessContact: "Night operations",
      })
    ).statusCode,
  ).toBe(204);
  expect(
    (
      await patch("/api/environments/" + envId + "/settings", {
        hitsWindowDays: 16,
      })
    ).statusCode,
  ).toBe(204);
  expect((await putPaths(admin, 1, [])).statusCode).toBe(200);
  await runRuleExpiry(db, { paths: [expiryPath] }, new Date("2099-03-16"));
  const expired = await download(2);
  expect(expired.json()).toMatchObject({
    commit: { actorId: "tool:rule-expiry" },
    instanceSettings: {
      settleSeconds: 18,
      deploymentToolPaths: [expiryPath],
      additionalToolPaths: [],
      accessContact: "Night operations",
      publicOrigin: origin,
      toolClientId: null,
      toolSubnetIds: [],
    },
    environmentSettings: [{ id: envId, hitsWindowDays: 16 }],
    rules: [{ id: "temporary", enabled: false }],
  });
  expect(expired.body).not.toContain("legacyDisplayMode");
  expect((await download(1)).rawPayload).toEqual(original.rawPayload);
  expect(
    (
      await sql`select kind,id,first_version,end_version from version_fact
    where kind='legacyInventory' or id in ('legacyDisplayMode','publicOrigin') order by kind,id`.execute(
        db,
      )
    ).rows,
  ).toEqual([
    {
      kind: "legacyInventory",
      id: "fixture",
      first_version: 0,
      end_version: null,
    },
    {
      kind: "setting",
      id: "legacyDisplayMode",
      first_version: 0,
      end_version: null,
    },
    {
      kind: "setting",
      id: "publicOrigin",
      first_version: 1,
      end_version: null,
    },
  ]);
}, 20000);

it("holds a closing Tool path and prepares a private deny change once, even after an outage", async () => {
  const human = await session("operator");
  await policy(human, "none");
  for (const [id, action] of [
    ["outbound", "allow"],
    ["fallback", "deny"],
  ] as const) {
    expect(
      (
        await post(
          app,
          human,
          await edit(human, id, id, "create", {
            action,
            owner: { kind: "user", id: "legacy-id" },
            expiryDate: "2099-03-15",
          }),
        )
      ).statusCode,
    ).toBe(201);
  }
  const queueSchema = schema + "_expiry";
  await migrateJobQueue(address.href, queueSchema);
  const stop = await startInstanceWorker(
    address.href,
    { permissions: async () => {}, expiry: () => sweep("2099-03-22") },
    queueSchema,
  );
  try {
    await expect
      .poll(async () => (await report(human)).prepared.length, {
        timeout: 10000,
      })
      .toBe(1);
  } finally {
    await stop();
    await root.schema.dropSchema(queueSchema).cascade().execute();
  }
  await sweep("2099-03-23");
  const result = await report(human);
  expect(result.prepared).toEqual([
    expect.objectContaining({
      ruleId: "fallback",
      proposedRule: expect.objectContaining({
        enabled: false,
        action: "deny",
      }) as unknown,
    }),
  ]);
  expect(result.notices).toEqual([
    expect.objectContaining({ kind: "held", audience: "instanceAdmins" }),
    expect.objectContaining({
      kind: "held",
      audience: "user",
      recipientId: "legacy-id",
      targetStatus: "unresolvedOwner",
      severity: "high",
      reason: "closingToolPath",
    }),
  ]);
  expect(
    (
      await app.inject({ url: "/api/rule-base", cookies: human })
    ).json<RuleWorkspace>().changeSet,
  ).toBeNull();
  expect(
    (await app.inject({ url: "/api/versions", cookies: human })).json<
      VersionHeader[]
    >(),
  ).toHaveLength(3);
  expect(
    (
      await app.inject({
        url: "/api/instance/rule-expiry",
        cookies: await session("outsider", false),
      })
    ).statusCode,
  ).toBe(403);
  const proposal = result.prepared[0];
  if (!proposal) throw new Error("Missing prepared Change set");
  const { setId } = proposal;
  const delegated = await session(editorId, false);
  const claim = (cookies = delegated) =>
    app.inject({
      method: "POST",
      url: "/api/instance/rule-expiry/" + setId + "/claim",
      cookies,
      headers: { origin },
    });
  expect((await claim()).statusCode).toBe(403);
  expect(
    (
      await app.inject({
        url: "/api/access/assignments",
        method: "PUT",
        cookies: human,
        headers: { origin },
        payload: {
          scope: "instance",
          role: "admin",
          kind: "user",
          principalId: editorId,
        },
      })
    ).statusCode,
  ).toBe(204);
  expect((await report(delegated)).prepared).toHaveLength(1);
  expect((await claim()).statusCode).toBe(200);
  expect((await claim()).statusCode).toBe(200);
  const audit = (
    await app.inject({
      url: "/api/audit-log?q=claimExpiredDeny",
      cookies: human,
    })
  ).json<{ entries: AuditEntry[] }>();
  expect(audit.entries).toMatchObject([
    { action: "claimExpiredDeny", setId, actorId: editorId },
  ]);
  const workspace = (
    await app.inject({ url: "/api/rule-base", cookies: delegated })
  ).json<RuleWorkspace>();
  if (!workspace.changeSet) throw new Error("Missing claimed Change set");
  expect(workspace.changeSet.id).toBe(setId);
  expect((await report(human)).prepared).toEqual([]);
  await expect
    .poll(
      async () =>
        (
          await app.inject({
            url: "/api/change-sets/current/preview",
            cookies: delegated,
          })
        ).json<{ summary: { status: string } | null }>().summary?.status,
      { timeout: 10000 },
    )
    .toBe("ready");

  expect(
    (
      await post(app, delegated, {
        setId,
        token: workspace.token,
        revision: workspace.changeSet.revision,
        description: "Operator approved deny removal",
      })
    ).statusCode,
  ).toBe(201);
}, 30000);

it("discovers and claims an expired deny using every currently affected Zone", async () => {
  const admin = await session("bootstrap");
  const editor = await session(editorId, false);
  const partialId = randomUUID();
  const partial = await session(partialId, false);
  const second = "second-zone";
  await addSecondZone(second);
  const assign = async (
    scope: string,
    principalId: string,
    role: string,
    kind = "user",
  ) => {
    const result = await app.inject({
      method: "PUT",
      url: "/api/access/assignments",
      headers: { origin },
      cookies: admin,
      payload: { scope, principalId, role, kind },
    });
    expect(result.statusCode, result.body).toBe(204);
  };
  await assign("environment:" + envId, editorId, "editor");
  await assign("zone:" + zone.id, partialId, "editor");
  await policy(admin, "none");
  const address = {
    id: "expiry-target",
    name: "Expiry target",
    kind: "ip",
    address: "10.0.0.5",
  };
  const saveAddress = async (verb: string, ip: string) => {
    const result = await app.inject({
      method: "PUT",
      url: "/api/objects/addresses/" + address.id,
      headers: { origin },
      cookies: editor,
      payload: {
        verb,
        token: (await workspace(editor)).token,
        object: { ...address, address: ip },
      },
    });
    expect(result.statusCode, result.body).toBe(200);
    return result.json<RuleWorkspace>();
  };
  await saveAddress("create", address.address);
  const create = await edit(
    editor,
    "temporary-deny",
    "Temporary deny",
    "create",
    { destination: [address.id], expiryDate: "2099-03-15" },
  );
  expect((await post(app, editor, create)).statusCode).toBe(201);
  await sweep("2099-03-16");
  const endpoint = await replica.listen({ host: "127.0.0.1", port: 0 });
  const headers = (cookies: Cookies) => ({
    cookie: "__Host-nsgfw-session=" + cookies["__Host-nsgfw-session"],
    origin,
  });
  const proposals = async (cookies: Cookies) => {
    const result = await fetch(endpoint + "/api/me/rule-expiry/proposals", {
      headers: headers(cookies),
    });
    expect(result.status).toBe(200);
    return (await result.json()) as { setId: string; ruleId: string }[];
  };
  const [proposal] = await proposals(partial);
  if (!proposal) throw Error("Missing proposal for original Zone");
  const { setId } = proposal;
  const claim = (cookies: Cookies, id = setId) =>
    fetch(endpoint + "/api/instance/rule-expiry/" + id + "/claim", {
      method: "POST",
      headers: headers(cookies),
    });
  const unrelatedId = randomUUID();
  const unrelated = await session(unrelatedId, false);
  await assign("zone:" + second, unrelatedId, "editor");
  expect(await proposals(unrelated)).toEqual([]);
  expect((await claim(unrelated)).status).toBe(404);
  const changed = await saveAddress("edit", "10.0.1.5");
  await readyPreview(editor);
  if (!changed.changeSet) throw Error("Missing address edit");
  expect((await workspace(editor)).changeSet?.id).toBe(changed.changeSet.id);
  expect(
    (
      await post(app, editor, {
        token: changed.token,
        setId: changed.changeSet.id,
        revision: changed.changeSet.revision,
        description: "Move target to second Zone",
      })
    ).statusCode,
  ).toBe(201);
  expect(await proposals(partial)).toEqual([]);
  expect((await claim(partial)).status).toBe(404);
  expect((await claim(partial, randomUUID())).status).toBe(404);
  await assign("zone:" + second, ownerGroup, "editor", "group");
  await db
    .updateTable("auth_session")
    .set({ group_ids: [ownerGroup], group_checked_at: new Date() })
    .where("object_id", "=", partialId)
    .execute();
  expect(await proposals(partial)).toMatchObject([{ setId }]);
  // The original Session still has the Group. Claim and discovery use the
  // latest tenant-wide Membership evidence, which expires independently.
  const expired = await sql`update bearer_membership
    set checked_at=clock_timestamp()-interval '16 minutes'
    where tenant_id=${tenantId} and object_id=${partialId}::uuid
    returning object_id`.execute(db);
  expect(expired.rows).toHaveLength(1);
  expect((await claim(partial)).status).toBe(404);
  expect(await proposals(partial)).toEqual([]);
  await assign("environment:" + envId, editorId, "viewer");
  expect(await proposals(editor)).toEqual([]);
  expect((await claim(editor)).status).toBe(403);
  await assign("environment:" + envId, editorId, "editor");
  expect(await proposals(editor)).toMatchObject([
    { setId, ruleId: "temporary-deny" },
  ]);
  expect(
    (await app.inject({ url: "/api/instance/rule-expiry", cookies: editor }))
      .statusCode,
  ).toBe(403);
  expect((await claim(editor)).status).toBe(200);
  expect((await claim(editor)).status).toBe(200);
  expect(await proposals(editor)).toEqual([]);
  const audit = (
    await app.inject({
      url: "/api/audit-log?q=claimExpiredDeny",
      cookies: admin,
    })
  ).json<{ entries: AuditEntry[] }>();
  expect(audit.entries).toMatchObject([
    {
      setId,
      actorId: editorId,
      scopes: [
        "environment:" + envId,
        "subscription:" + subscriptionId,
        "vnet:" + vnetId,
        "zone:" + zone.id,
        "zone:" + second,
      ].sort(),
    },
  ]);
  // A claimed proposal is now an editor's private Change set. An unrelated publication
  // rotates its token, while replaying the claim still returns the same workspace.
  const beforeRebase = await workspace(editor);
  expect(
    (
      await post(
        app,
        admin,
        await edit(admin, "independent", "Independent", "create"),
      )
    ).statusCode,
  ).toBe(201);
  const claimed = await workspace(editor);
  expect(claimed.changeSet).toMatchObject({ id: setId, baseVersion: 3 });
  expect(claimed.token).not.toBe(beforeRebase.token);
  expect((await claim(editor)).status).toBe(200);
  if (!claimed.changeSet) throw Error("Missing claimed Change set");
  await readyPreview(editor);
  const commit = {
    setId,
    revision: claimed.changeSet.revision,
    token: claimed.token,
    description: "Disable expired deny",
  };
  await policy(admin, "approver");
  expect((await post(app, editor, commit)).json()).toEqual({
    reason: "approvalRequired",
  });
  await policy(admin, "none");
  expect((await post(app, editor, commit)).statusCode).toBe(201);
  for (const [version, enabled] of [
    [1, true],
    [2, true],
    [3, true],
    [4, false],
  ] as const) {
    const historical = await app.inject({
      url: "/api/versions/" + String(version) + "/export",
      cookies: admin,
    });
    expect(historical.json()).toMatchObject({
      rules: expect.arrayContaining([
        expect.objectContaining({ id: "temporary-deny", enabled }),
      ]) as unknown,
    });
  }
}, 30000);

it("allows only one editor to claim a prepared deny across replicas", async () => {
  const owner = await session("proposal-publisher");
  await policy(owner, "none");
  const request = await edit(
    owner,
    "expiring-deny",
    "Temporary deny",
    "create",
    { expiryDate: "2099-03-15" },
  );
  expect((await post(app, owner, request)).statusCode).toBe(201);
  await sweep("2099-03-16");
  const [proposal] = (await report(owner)).prepared;
  if (!proposal) throw new Error("Missing prepared deny");
  const editors = await Promise.all([
    session("claimant-a"),
    session("claimant-b"),
  ]);
  const [firstParked, secondParked] = await Promise.all([
    edit(editors[0], "private-first", "Private first", "create"),
    edit(editors[1], "private-second", "Private second", "create"),
  ]);
  const claim = (replica: typeof app, cookies: Cookies) =>
    replica.inject({
      method: "POST",
      url: "/api/instance/rule-expiry/" + proposal.setId + "/claim",
      headers: { origin },
      cookies,
    });
  const responses = await Promise.all([
    claim(app, editors[0]),
    claim(replica, editors[1]),
  ]);
  expect(responses.map((r) => r.statusCode).sort()).toEqual([200, 404]);
  const [winner, other] =
    responses[0].statusCode === 200 ? editors : [editors[1], editors[0]];
  expect((await workspace(winner)).changeSet?.id).toBe(proposal.setId);
  const [winnerParked, otherParked] =
    responses[0].statusCode === 200
      ? [firstParked, secondParked]
      : [secondParked, firstParked];
  expect((await workspace(other)).changeSet?.id).toBe(otherParked.setId);
  expect(
    (await app.inject({ url: "/api/change-sets", cookies: winner })).json(),
  ).toMatchObject({
    sets: [
      { id: proposal.setId, current: true },
      { id: winnerParked.setId, current: false, editCount: 1 },
    ],
  });
  expect((await claim(app, winner)).statusCode).toBe(200);
  const entries = await db
    .selectFrom("audit_entry")
    .select("id")
    .where("action", "=", "claimExpiredDeny")
    .where("setId", "=", proposal.setId)
    .where("result", "=", "success")
    .execute();
  expect(entries).toHaveLength(1);
}, 20000);

it("invalidates a prepared deny proposal and a held allow when a later human Commit extends their expiry", async () => {
  const admin = await session("admin");
  await policy(admin, "none");
  for (const [id, action] of [
    ["deny", "deny"],
    ["allow", "allow"],
  ] as const) {
    expect(
      (
        await post(
          app,
          admin,
          await edit(admin, id, id, "create", {
            action,
            expiryDate: "2099-03-15",
          }),
        )
      ).statusCode,
    ).toBe(201);
  }
  await sweep("2099-03-15", []);
  const before = await report(admin);
  const old = before.prepared[0]?.setId;
  if (!old) throw Error("Missing original deny proposal");
  expect(before.notices).toContainEqual(
    expect.objectContaining({ kind: "held", reason: "missingToolPaths" }),
  );
  for (const [id, action] of [
    ["deny", "deny"],
    ["allow", "allow"],
  ] as const) {
    expect(
      (
        await post(
          app,
          admin,
          await edit(admin, id, id, "edit", {
            action,
            expiryDate: "2099-04-30",
          }),
        )
      ).statusCode,
    ).toBe(201);
  }
  await sweep("2099-03-16");
  expect(
    await db
      .selectFrom("change_set")
      .select(["discarded", "base_version"])
      .where("id", "=", old)
      .executeTakeFirstOrThrow(),
  ).toEqual({ discarded: true, base_version: 3 });
  expect((await report(admin)).prepared).toEqual([]);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/instance/rule-expiry/" + old + "/claim",
        cookies: admin,
        headers: { origin },
      })
    ).statusCode,
  ).toBe(409);
  expect(
    (await app.inject({ url: "/api/versions", cookies: admin }))
      .json<VersionHeader[]>()
      .map((v) => v.number),
  ).toEqual([4, 3, 2, 1, 0]);
}, 20000);

it("rebases private drafts and reports whole-Rule conflicts when the tool publishes expiry", async () => {
  const publisher = await session("expiry-publisher");
  const independent = await session("independent-author");
  const overlapping = await session("overlapping-author");
  await policy(publisher, "none");
  const temporary: Partial<Rule> = {
    source: [anyAddress.id],
    destination: [zone.id],
    action: "allow",
    expiryDate: "2099-03-15",
  };
  const initial = await edit(
    publisher,
    "temporary",
    "Temporary",
    "create",
    temporary,
  );
  expect((await post(app, publisher, initial)).statusCode).toBe(201);
  const unrelated = await edit(independent, "separate", "Separate", "create");
  const related = await edit(
    overlapping,
    "temporary",
    "Private rename",
    "edit",
    temporary,
  );

  // A preceding replica may already own the author row before it requests the policy lock.
  await db.transaction().execute(async (older) => {
    await older
      .selectFrom("user_preferences")
      .select("object_id")
      .where("tenant_id", "=", tenantId)
      .where("object_id", "=", "independent-author")
      .forUpdate()
      .executeTakeFirstOrThrow();
    await expect(sweep("2099-03-15")).rejects.toMatchObject({
      errors: [{ code: "55P03" }],
    });
    expect(
      (
        await sql<{
          number: number;
        }>`select number from version_commit order by number`.execute(older)
      ).rows,
    ).toEqual([{ number: 1 }]);
  });
  await sweep("2099-03-15");
  await sweep("2099-03-15");

  const rebased = await workspace(independent);
  expect(rebased.changeSet).toMatchObject({
    id: unrelated.setId,
    baseVersion: 2,
  });
  expect(rebased.token).not.toBe(unrelated.token);
  expect(rebased.rules.find((r) => r.id === "temporary")).toMatchObject({
    enabled: false,
  });
  expect(rebased.rules.find((r) => r.id === "separate")).toMatchObject({
    name: "Separate",
  });
  expect((await post(app, independent, unrelated)).statusCode).toBe(409);
  const conflict = await app.inject({
    url: "/api/change-sets/current/conflicts",
    cookies: overlapping,
  });
  expect(conflict.statusCode).toBe(200);
  expect(conflict.json()).toMatchObject({
    setId: related.setId,
    baseVersion: 2,
    conflicts: [
      {
        kind: "rule",
        entity_id: "temporary",
        ours: { name: "Private rename", enabled: true },
        theirs: { name: "Temporary", enabled: false },
      },
    ],
  });
  await readyPreview(independent);
  if (!rebased.changeSet) throw new Error("Missing rebased draft");
  const committed = await post(app, independent, {
    ...unrelated,
    revision: rebased.changeSet.revision,
    token: rebased.token,
  });
  expect(committed.statusCode, committed.body).toBe(201);
  expect(committed.json()).toMatchObject({ number: 3 });
}, 20000);

it("serializes an expiry Commit with an administrator extending the same Rule", async () => {
  const admin = await session("author");
  await policy(admin, "none");
  const expiryDate = "2099-03-15";
  const expiry = (date: string): Partial<Rule> => ({
    source: [anyAddress.id],
    destination: [zone.id],
    action: "allow",
    expiryDate: date,
  });
  expect(
    (
      await post(
        app,
        admin,
        await edit(
          admin,
          "temporary",
          "Temporary",
          "create",
          expiry(expiryDate),
        ),
      )
    ).statusCode,
  ).toBe(201);
  const extending = await edit(
    admin,
    "temporary",
    "Temporary",
    "edit",
    expiry("2099-06-15"),
  );
  const [human] = await Promise.all([
    post(app, admin, extending),
    sweep("2099-03-15"),
  ]);
  expect([201, 409]).toContain(human.statusCode);
  const published = (
    await app.inject({
      url: "/api/versions/compare?from=1&to=2",
      cookies: admin,
    })
  ).json<{ changes: { kind: string; after?: Rule }[] }>();
  expect(published.changes.find((c) => c.kind === "rule")?.after).toMatchObject(
    human.statusCode === 201
      ? { enabled: true, expiryDate: "2099-06-15" }
      : { enabled: false, expiryDate },
  );
  await sweep("2099-03-16");
  const versions = (
    await app.inject({ url: "/api/versions", cookies: admin })
  ).json<VersionHeader[]>();
  expect(versions.map((v) => v.number)).toEqual([2, 1, 0]);
}, 20000);

it("enables Commit in Review for an Environment editor onboarding a new Zone", async () => {
  const admin = await session("bootstrap"),
    editor = await session(editorId, false);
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
  await policy(admin, "none");
  expect(
    (
      await app.inject({
        url: "/api/access/assignments",
        method: "PUT",
        cookies: admin,
        headers: { origin },
        payload: {
          scope: "environment:" + envId,
          role: "editor",
          kind: "user",
          principalId: editorId,
        },
      })
    ).statusCode,
  ).toBe(204);
  const target = {
    environmentId: envId,
    subnetId: onboardingVnetId + "/subnets/blue",
  };
  const proposal = (
    await app.inject({
      url: "/api/zones/onboarding?" + new URLSearchParams(target).toString(),
      cookies: editor,
    })
  ).json<ZoneProposal>();
  const saved = await app.inject({
    url: "/api/zones/onboarding",
    method: "POST",
    cookies: editor,
    headers: { origin },
    payload: {
      ...target,
      token: proposal.token,
      proposalKey: proposal.proposalKey,
      name: "Workload",
      includeDns: false,
      egressPosture: "strict",
    },
  });
  expect(saved.statusCode, saved.body).toBe(200);
  const reviewed = async () =>
    (
      await app.inject({
        url: "/api/change-sets/current/preview",
        cookies: editor,
      })
    ).json<{
      summary: { status: string } | null;
      missingEditorScopes: string[];
      token: string;
      setId: string;
      revision: number;
    }>();
  await expect
    .poll(async () => (await reviewed()).summary?.status, { timeout: 10000 })
    .toBe("ready");
  const { missingEditorScopes, token, setId, revision } = await reviewed();
  expect(missingEditorScopes).toEqual([]);
  expect(
    (
      await post(app, editor, {
        token,
        setId,
        revision,
        description: "Onboard private subnet",
      })
    ).statusCode,
  ).toBe(201);
}, 20000);

const pathUrl = "/api/instance/tool-paths";
async function putPaths(
  cookies: Cookies,
  revision: number,
  additions: readonly ToolPath[],
  server = app,
) {
  return server.inject({
    url: pathUrl,
    method: "PUT",
    headers: { origin },
    cookies,
    payload: { revision, additions },
  });
}
async function latestReview(cookies: Cookies) {
  const current = async () =>
    (
      await app.inject({ cookies, url: "/api/change-sets/current/preview" })
    ).json<{
      setId: string;
      revision: number;
      token: string;
      summary: { status: string } | null;
    }>();
  await expect
    .poll(async () => (await current()).summary?.status, { timeout: 10000 })
    .toBe("ready");
  const { setId, revision, token } = await current();
  const artifact = (
    await app.inject({
      cookies,
      url: `/api/change-sets/${setId}/previews/${String(revision)}`,
    })
  ).json<{ artifact: DraftPreview }>().artifact;
  if (artifact.status !== "ready" || !artifact.toolPaths)
    throw new Error("Missing ready Tool path Preview");
  return { request: { setId, revision, token }, impact: artifact.toolPaths };
}

it("protects deployment paths and serializes audited admin additions across HTTP replicas", async () => {
  const url = (await app.listen({ host: "127.0.0.1", port: 0 })) + pathUrl;
  const owner = await session("path-admin"),
    outsider = await session("path-guest", false);
  const cookie = (c: Cookies) =>
    "__Host-nsgfw-session=" + c["__Host-nsgfw-session"];
  expect((await fetch(url)).status).toBe(401);
  expect(
    (await fetch(url, { headers: { cookie: cookie(outsider) } })).status,
  ).toBe(403);
  const body = JSON.stringify({ revision: 0, additions: [expiryPath] });
  for (const headers of [
    { cookie: cookie(outsider), origin },
    { cookie: cookie(owner), origin: "https://other.test" },
  ]) {
    expect(
      (
        await fetch(url, {
          method: "PUT",
          headers: { ...headers, "content-type": "application/json" },
          body,
        })
      ).status,
    ).toBe(403);
  }
  expect(
    (
      await app.inject({
        url: pathUrl,
        method: "PUT",
        cookies: owner,
        headers: { origin },
        payload: { revision: 0, additions: [], deployment: [] },
      })
    ).statusCode,
  ).toBe(400);
  expect(
    (
      await app.inject({
        url: pathUrl,
        method: "PUT",
        cookies: owner,
        headers: { origin },
        payload: { revision: 0, additions: [{ ...expiryPath, port: 65536 }] },
      })
    ).statusCode,
  ).toBe(400);
  const dependencies = [[expiryPath], [{ ...expiryPath, port: 53 }]] as const;
  const writes = await Promise.all([
    putPaths(owner, 0, dependencies[0], app),
    putPaths(owner, 0, dependencies[1], replica),
  ]);
  expect(writes.map((x) => x.statusCode).sort()).toEqual([200, 409]);
  const additions =
    writes[0].statusCode === 200 ? dependencies[0] : dependencies[1];
  expect(
    await (await fetch(url, { headers: { cookie: cookie(owner) } })).json(),
  ).toMatchObject({ revision: 1, deployment: options.paths, additions });
  expect((await putPaths(owner, 0, additions)).statusCode).toBe(200);
  expect((await putPaths(owner, 1, [])).statusCode).toBe(200);
  expect(
    (await replica.inject({ url: pathUrl, cookies: owner })).json(),
  ).toEqual({
    deployment: options.paths,
    ownSubnetIds: [],
    revision: 2,
    additions: [],
  });
  const history = (
    await replica.inject({
      url: "/api/audit-log?kind=settings&q=setToolPaths",
      cookies: owner,
    })
  ).json<{ entries: AuditEntry[] }>();
  expect(history.entries).toHaveLength(2);
  expect(history.entries[0]).toMatchObject({
    actorId: "path-admin",
    scopes: ["instance"],
    action: "setToolPaths",
  });
  const lastEdit = history.entries[0];
  if (!lastEdit) throw new Error("Missing Tool path audit entry");
  expect(JSON.parse(lastEdit.reason)).toEqual({
    before: additions,
    after: [],
  });
});

it("requires a live Instance admin Session to change Tool paths and rolls back when audit fails", async () => {
  const owner = await session("bootstrap"),
    id = randomUUID(),
    delegated = await session(id, false);
  const assign = (scope: string, role: string) =>
    app.inject({
      method: "PUT",
      url: "/api/access/assignments",
      headers: { origin },
      cookies: owner,
      payload: { scope, role, kind: "user", principalId: id },
    });
  for (const [scope, role] of [
    ["instance", "viewer"],
    ["instance", "editor"],
    ["environment:" + envId, "admin"],
  ] as const) {
    expect((await assign(scope, role)).statusCode).toBe(204);
    for (const method of ["GET", "HEAD"] as const)
      expect(
        (await app.inject({ method, url: pathUrl, cookies: delegated }))
          .statusCode,
      ).toBe(403);
    expect((await putPaths(delegated, 0, [expiryPath])).statusCode).toBe(403);
  }
  expect((await assign("instance", "admin")).statusCode).toBe(204);
  expect(
    (await app.inject({ url: pathUrl, cookies: delegated })).statusCode,
  ).toBe(200);
  await withoutAudit(async () => {
    expect((await putPaths(delegated, 0, [expiryPath])).statusCode).toBe(500);
  });
  expect((await putPaths(delegated, 0, [expiryPath])).json()).toEqual({
    revision: 1,
    additions: [expiryPath],
  });

  // The HTTP Session check succeeds before the publication lock is released. Its
  // expiry must still prevent the queued transaction from changing the policy.
  const hash = createHash("sha256")
    .update(delegated["__Host-nsgfw-session"])
    .digest("base64url");
  const threshold = new Date(Date.now() + 5 * 60_000);
  await db
    .updateTable("auth_session")
    .set({ idle_until: threshold })
    .where("session_hash", "=", hash)
    .execute();
  let pending: ReturnType<typeof putPaths> | undefined;
  await db.transaction().execute(async (trx) => {
    await approvalLevel(trx, true);
    pending = putPaths(delegated, 1, []);
    await expect
      .poll(async () => {
        const row = await db
          .selectFrom("auth_session")
          .select("idle_until")
          .where("session_hash", "=", hash)
          .executeTakeFirstOrThrow();
        return row.idle_until > threshold;
      })
      .toBe(true);
    await trx
      .updateTable("auth_session")
      .set({ expires_at: new Date(0) })
      .where("session_hash", "=", hash)
      .execute();
  });
  expect((await pending)?.statusCode).toBe(403);
  expect(
    (await replica.inject({ url: pathUrl, cookies: owner })).json(),
  ).toMatchObject({ revision: 1, additions: [expiryPath] });
  const history = (
    await app.inject({
      url: "/api/audit-log?kind=settings&q=setToolPaths",
      cookies: owner,
    })
  ).json<{ entries: AuditEntry[] }>();
  expect(history.entries).toHaveLength(1);
  expect(history.entries[0]).toMatchObject({
    actorId: id,
    scopes: ["instance"],
  });
});

it("binds Tool path confirmation to the reviewed Revision and settings, and keeps one scoped receipt for concurrent retries", async () => {
  const owner = await session("confirm-admin"),
    editor = await session(editorId, false);
  const setRole = (role: "viewer" | "editor") =>
    app.inject({
      url: "/api/access/assignments",
      method: "PUT",
      cookies: owner,
      headers: { origin },
      payload: {
        scope: "zone:" + zone.id,
        role,
        kind: "user",
        principalId: editorId,
      },
    });
  expect((await setRole("editor")).statusCode).toBe(204);
  await policy(owner, "none");
  const dependency = {
    ...expiryPath,
    source: { ...expiryPath.source, address: "10.0.0.0/24" },
  };
  const host = {
    id: "resolver-host",
    kind: "ip",
    name: "Resolver",
    address: expiryPath.source.address,
  };
  await db
    .insertInto("rule_base_value")
    .values({
      kind: "address",
      id: host.id,
      first_version: 0,
      end_version: null,
      value: JSON.stringify(host),
    })
    .execute();
  expect((await putPaths(owner, 0, [dependency])).statusCode).toBe(200);
  const allow = await edit(owner, "dns", "Allow dependency", "create", {
    source: [host.id],
    action: "allow",
    expiryDate: "2099-03-15",
  });
  const initial = await latestReview(owner);
  expect(initial.impact).toMatchObject({
    hold: null,
    results: [
      { status: "safe" },
      { status: "safe", before: "deny", after: "mixed", path: dependency },
    ],
  });
  expect((await post(app, owner, allow)).statusCode).toBe(201);
  // Record V1 as deployed so closing its Tool path needs a live Stage 1 check.
  const publishedPolicy = await db
    .selectFrom("version_translation")
    .select(["nsgs", "inventory"])
    .where("version", "=", 1)
    .executeTakeFirstOrThrow();
  for (const nsg of versionWriteState({ ...publishedPolicy, base }).nsgs)
    await db
      .updateTable("deployed_state")
      .set({ value: JSON.stringify(nsg) })
      .where("environment_id", "=", envId)
      .where("resource_id", "=", nsg.managedNsgId)
      .execute();
  // The worker has a safe deployment path; only the admin addition prevents this automatic Commit.
  await runRuleExpiry(
    db,
    { tenantId, paths: options.paths },
    new Date("2099-03-16T00:00:00Z"),
  );
  expect((await report(owner)).notices).toContainEqual(
    expect.objectContaining({ kind: "held", reason: "closingToolPath" }),
  );
  const change = await edit(editor, "dns", "Remove dependency", "edit", {
    source: [host.id],
    action: "allow",
    enabled: false,
  });
  const preview = await latestReview(editor);
  expect(preview.impact).toMatchObject({
    hold: "closingToolPath",
    results: [
      { status: "safe" },
      {
        status: "closing",
        before: "mixed",
        after: "deny",
        closingSource: host.address,
        path: dependency,
      },
    ],
  });
  expect((await post(app, editor, change)).json()).toEqual({
    reason: "toolPathConfirmationRequired",
  });
  const confirmation = {
    reviewKey: preview.impact.reviewKey,
    reason: "DNS moved to the secondary resolver.",
  };
  expect(
    (
      await post(app, editor, {
        ...change,
        toolPathConfirmation: { ...confirmation, reason: "   " },
      })
    ).statusCode,
  ).toBe(400);
  // Change settings after Stage 1 captures the reviewed Tool paths.
  let checkedPaths = false;
  await restartServer("replica", {
    commitPrecheck: async () => {
      expect((await putPaths(owner, 1, [])).statusCode).toBe(200);
      expect((await putPaths(owner, 2, [dependency])).statusCode).toBe(200);
      checkedPaths = true;
      return null;
    },
  });
  expect(
    (
      await post(replica, editor, {
        ...change,
        toolPathConfirmation: confirmation,
      })
    ).json(),
  ).toEqual({ reason: "previewChanged" });
  expect(checkedPaths).toBe(true);
  await restartServer("replica", {});
  const refreshed = await latestReview(editor);
  expect(refreshed.request.revision).toBe(change.revision + 1);
  expect(
    (
      await post(app, editor, { ...change, toolPathConfirmation: confirmation })
    ).json(),
  ).toEqual({ reason: "staleRevision" });
  expect(
    (
      await post(app, editor, {
        ...change,
        ...refreshed.request,
        toolPathConfirmation: confirmation,
      })
    ).json(),
  ).toEqual({ reason: "toolPathConfirmationRequired" });
  const approved = {
    ...change,
    ...refreshed.request,
    toolPathConfirmation: {
      ...confirmation,
      reviewKey: refreshed.impact.reviewKey,
    },
  };
  expect((await setRole("viewer")).statusCode).toBe(204);
  expect((await post(app, editor, approved)).statusCode).toBe(403);
  expect((await setRole("editor")).statusCode).toBe(204);
  await withoutAudit(async () => {
    expect((await post(app, editor, approved)).statusCode).toBe(500);
  });
  expect(
    (await app.inject({ url: "/api/versions", cookies: owner }))
      .json<VersionHeader[]>()
      .map((v) => v.number),
  ).toEqual([1, 0]);
  const published = await Promise.all([
    post(app, editor, approved),
    post(replica, editor, approved),
  ]);
  expect(published.map((x) => x.statusCode).sort()).toEqual([200, 201]);
  expect(published.map((x) => x.json<{ number: number }>())).toEqual([
    { number: 2 },
    { number: 2 },
  ]);
  expect(
    (
      await post(replica, editor, {
        ...approved,
        toolPathConfirmation: {
          ...approved.toolPathConfirmation,
          reason: "Another reason",
        },
      })
    ).statusCode,
  ).toBe(409);
  const entries = (
    await app.inject({
      url: "/api/audit-log?scope=zone:edge&q=confirmToolPathClosure",
      cookies: owner,
    })
  ).json<{ entries: AuditEntry[] }>().entries;
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({
    actorId: editorId,
    reason: confirmation.reason,
    setId: change.setId,
    ticket: "NET-4",
    scopes: ["environment:" + envId, "vnet:" + zone.vnetId, "zone:edge"].sort(),
  });
  const entry = entries[0];
  if (!entry) throw new Error("Missing confirmation audit entry");
  expect(entry.subject).toContain(refreshed.impact.reviewKey);
  expect(JSON.parse(entry.result)).toEqual(
    refreshed.impact.results.filter((r) => r.status === "closing"),
  );
}, 30000);

it("requires the new Tool path confirmation after editing Internal address space", async () => {
  const owner = await session("internal-space-confirmation");
  await allowCommit(owner);
  expect((await putPaths(owner, 0, [expiryPath])).statusCode).toBe(200);
  const allow = await edit(
    owner,
    "tool-path",
    "Allow managed dependency",
    "create",
    { action: "allow" },
  );
  expect((await post(app, owner, allow)).statusCode).toBe(201);
  await edit(owner, "tool-path", "Close managed dependency", "edit", {
    action: "allow",
    enabled: false,
  });
  const prior = await latestReview(owner);
  expect(prior.impact.hold).toBe("closingToolPath");
  const stage = await app.inject({
    method: "PUT",
    url: "/api/instance/internal-address-space",
    cookies: owner,
    headers: { origin },
    payload: { token: prior.request.token, value: ["10.0.0.0/8", "fd12::/16"] },
  });
  expect(stage.statusCode, stage.body).toBe(200);
  const next = await latestReview(owner);
  expect(next.request.setId).toBe(prior.request.setId);
  expect(next.request.revision).toBeGreaterThan(prior.request.revision);
  expect(next.impact.hold).toBe("closingToolPath");
  expect(next.impact.reviewKey).not.toBe(prior.impact.reviewKey);
  const submit = (reviewKey: string) =>
    post(app, owner, {
      ...next.request,
      description: "Update Internal address space and retire the dependency",
      toolPathConfirmation: { reviewKey, reason: "Dependency retired" },
    });
  const stale = await submit(prior.impact.reviewKey);
  expect(stale.statusCode).toBe(409);
  expect(stale.json()).toEqual({ reason: "toolPathConfirmationRequired" });
  const published = await submit(next.impact.reviewKey);
  expect(published.statusCode, published.body).toBe(201);
}, 20000);

it("requires a fresh Tool path confirmation after a concurrent Commit rebases and resolves the Rule", async () => {
  const publisher = await session("dependency-operator");
  const editor = await session("dependency-editor");
  const primary = expiryPath;
  const secondary = {
    ...primary,
    source: { ...primary.source, address: "10.0.0.18" },
  };
  await policy(publisher, "none");
  expect((await putPaths(publisher, 0, [primary])).statusCode).toBe(200);
  const address = {
    id: "replacement-host",
    name: "Replacement host",
    kind: "ip",
    address: secondary.source.address,
  };
  const object = await app.inject({
    method: "PUT",
    url: "/api/objects/addresses/" + address.id,
    cookies: publisher,
    headers: { origin },
    payload: {
      verb: "create",
      token: (await workspace(publisher)).token,
      object: address,
    },
  });
  expect(object.statusCode, object.body).toBe(200);
  const active = await edit(
    publisher,
    "allow-resolver",
    "Allow resolver",
    "create",
    { action: "allow" },
  );
  expect((await post(app, publisher, active)).statusCode).toBe(201);
  const disable = await edit(
    editor,
    "allow-resolver",
    "Disable resolver",
    "edit",
    { action: "allow", enabled: false },
  );
  const original = await latestReview(editor);
  expect(
    original.impact.results
      .filter((r) => r.status === "closing")
      .map((r) => r.path),
  ).toEqual([primary]);
  const stale = {
    reviewKey: original.impact.reviewKey,
    reason: "The original resolver moves.",
  };

  expect((await putPaths(publisher, 1, [primary, secondary])).statusCode).toBe(
    200,
  );
  const intervening = await edit(
    publisher,
    "allow-resolver",
    "Active resolver",
    "edit",
    { action: "allow" },
  );
  expect((await post(replica, publisher, intervening)).statusCode).toBe(201);
  expect(
    (
      await post(app, editor, { ...disable, toolPathConfirmation: stale })
    ).json(),
  ).toEqual({ reason: "staleRevision" });
  const conflictsUrl = "/api/change-sets/current/conflicts";
  const rebased = (
    await app.inject({ url: conflictsUrl, cookies: editor })
  ).json<{
    setId: string;
    baseVersion: number;
    revision: number;
    token: string;
    conflicts: { id: string; kind: string; entity_id: string; ours: Rule }[];
  }>();
  expect(rebased).toMatchObject({
    setId: disable.setId,
    baseVersion: 2,
    conflicts: [{ kind: "rule", entity_id: "allow-resolver" }],
  });
  expect(rebased.revision).toBeGreaterThan(disable.revision);
  const conflict = rebased.conflicts[0];
  if (!conflict) throw new Error("Expected the concurrent Rule edit");
  const replacement = { ...conflict.ours, enabled: true, source: [address.id] };
  const resolved = await app.inject({
    url: conflictsUrl + "/" + conflict.id,
    method: "POST",
    cookies: editor,
    headers: { origin },
    payload: {
      token: rebased.token,
      revision: rebased.revision,
      choice: "edit",
      value: replacement,
    },
  });
  expect(resolved.statusCode, resolved.body).toBe(204);

  const reviewed = await latestReview(editor);
  expect(reviewed.impact.reviewKey).not.toBe(stale.reviewKey);
  expect(reviewed.impact.results).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        path: primary,
        before: "allow",
        after: "deny",
        status: "closing",
      }),
      expect.objectContaining({
        path: secondary,
        before: "allow",
        after: "allow",
        status: "safe",
      }),
    ]),
  );
  expect(
    reviewed.impact.results.filter((r) => r.status === "closing"),
  ).toHaveLength(1);
  const request = { ...disable, ...reviewed.request };
  expect(
    (
      await post(replica, editor, { ...request, toolPathConfirmation: stale })
    ).json(),
  ).toEqual({ reason: "toolPathConfirmationRequired" });
  const confirmation = {
    reviewKey: reviewed.impact.reviewKey,
    reason: "Keep the replacement host and retire the original.",
  };
  const committed = await post(app, editor, {
    ...request,
    toolPathConfirmation: confirmation,
  });
  expect(committed.statusCode, committed.body).toBe(201);
  expect((await workspace(publisher)).rules).toContainEqual(replacement);
  const audit = (
    await app.inject({
      url: "/api/audit-log?kind=commits&q=confirmToolPathClosure",
      cookies: publisher,
    })
  ).json<{ entries: AuditEntry[] }>();
  expect(audit.entries).toHaveLength(1);
  expect(audit.entries[0]).toMatchObject({
    setId: disable.setId,
    reason: confirmation.reason,
  });
  const entry = audit.entries[0];
  if (!entry) throw new Error("Missing confirmation audit entry");
  expect(JSON.parse(entry.result)).toEqual(
    reviewed.impact.results.filter((r) => r.status === "closing"),
  );
}, 30000);

it("holds unverifiable Tool paths for manual and automatic Commits until the settings are corrected", async () => {
  const owner = await session("path-operator");
  await policy(owner, "none");
  expect(
    (
      await post(
        app,
        owner,
        await edit(owner, "dns", "Allow DNS", "create", {
          action: "allow",
          expiryDate: "2099-03-15",
        }),
      )
    ).statusCode,
  ).toBe(201);
  const incomplete = {
    ...expiryPath,
    source: { address: expiryPath.source.address },
  };
  expect((await putPaths(owner, 0, [incomplete])).statusCode).toBe(200);
  const request = await edit(owner, "dns", "Disable DNS", "edit", {
    action: "allow",
    enabled: false,
  });
  const review = await latestReview(owner);
  expect(review.impact).toMatchObject({
    hold: "unknownToolPath",
    results: [{ status: "safe" }, { status: "unverifiable" }],
  });
  expect(
    (
      await post(app, owner, {
        ...request,
        toolPathConfirmation: {
          reviewKey: review.impact.reviewKey,
          reason: "Cannot verify",
        },
      })
    ).json(),
  ).toEqual({ reason: "unknownToolPath" });
  await runRuleExpiry(
    db,
    { tenantId, paths: options.paths },
    new Date("2099-03-16T00:00:00Z"),
  );
  expect((await report(owner)).notices).toContainEqual(
    expect.objectContaining({ kind: "held", reason: "unknownToolPath" }),
  );
  expect((await putPaths(owner, 1, [])).statusCode).toBe(200);
  expect((await post(replica, owner, request)).json()).toEqual({
    reason: "previewChanged",
  });
  const fixed = await latestReview(owner);
  expect(fixed.impact.hold).toBeNull();
  expect(
    (await post(app, owner, { ...request, ...fixed.request })).statusCode,
  ).toBe(201);
}, 30000);

it("rechecks configured own subnets at listing, proposal, staging and publication against older observations", async () => {
  const owner = await session("onboarding-admin");
  await policy(owner, "none");
  const blue = onboardingVnetId + "/subnets/blue";
  await db
    .updateTable("environment")
    .set({ resource_group_pattern: "{vnetResourceGroup}" })
    .where("id", "=", envId)
    .execute();
  await addOnboardingMembership();
  await saveNetworkRead(db, envId, 1, onboardingFixture());
  expect(
    (
      await putPaths(owner, 0, [
        {
          source: { address: "192.0.2.8" },
          destination: { address: "10.26.2.9" },
          protocol: "tcp",
          port: 443,
        },
      ])
    ).statusCode,
  ).toBe(200);
  const query =
    "/api/zones/onboarding?" +
    new URLSearchParams({ environmentId: envId, subnetId: blue }).toString();
  const proposal = (
    await app.inject({ url: query, cookies: owner })
  ).json<ZoneProposal>();
  const input = {
    environmentId: envId,
    subnetId: blue,
    proposalKey: proposal.proposalKey,
    token: proposal.token,
    name: "DNS",
    egressPosture: "strict",
    includeDns: false,
  };
  await restartServer("replica", {
    toolSubnetIds: [blue.toUpperCase()],
  });
  const overview = (
    await replica.inject({ url: "/api/zones", cookies: owner })
  ).json<{ subnets: { id: string }[] }[]>();
  expect(
    overview.flatMap((x) => x.subnets).find((x) => x.id === blue),
  ).toMatchObject({
    classification: "notOnboardable",
    reasons: [{ code: "toolSubnet", evidence: blue }],
  });
  expect(
    (await replica.inject({ url: query, cookies: owner })).statusCode,
  ).toBe(409);
  const stage = (server: typeof app) =>
    server.inject({
      url: "/api/zones/onboarding",
      method: "POST",
      cookies: owner,
      headers: { origin },
      payload: input,
    });
  expect((await stage(replica)).json()).toEqual({
    reason: "candidateUnavailable",
  });
  expect((await stage(app)).statusCode).toBe(200);
  const ready = await latestReview(owner);
  expect(ready.impact).toMatchObject({
    hold: "closingToolPath",
    results: [
      { status: "safe" },
      { before: "allow", after: "deny", status: "closing" },
    ],
  });
  expect(
    (
      await post(app, owner, { ...ready.request, description: "Onboard DNS" })
    ).json(),
  ).toEqual({ reason: "toolPathConfirmationRequired" });
  expect(
    (
      await post(replica, owner, {
        ...ready.request,
        description: "Onboard DNS",
        toolPathConfirmation: {
          reviewKey: ready.impact.reviewKey,
          reason: "Move DNS",
        },
      })
    ).json(),
  ).toEqual({ reason: "candidateUnavailable" });
  expect(
    (await app.inject({ url: "/api/versions", cookies: owner })).json(),
  ).toHaveLength(1);
});

it("requires a configured dependency before publishing a manual Commit", async () => {
  await restartServer("app", { paths: [] });
  await restartServer("replica", { paths: [] });
  const owner = await session("unconfigured");
  await policy(owner, "none");
  const request = await edit(owner, "r", "Deny", "create");
  const draft = await latestReview(owner);
  expect(draft.impact).toMatchObject({ hold: "missingToolPaths", results: [] });
  expect(
    (
      await post(replica, owner, {
        ...request,
        toolPathConfirmation: {
          reviewKey: draft.impact.reviewKey,
          reason: "Blank configuration",
        },
      })
    ).json(),
  ).toEqual({ reason: "missingToolPaths" });
});

it("does not authorize a Commit from reconstructed NSGs when the managed baseline translation is missing", async () => {
  await db
    .deleteFrom("legacy_version_translation")
    .where("version", "=", 0)
    .execute();
  const owner = await session("legacy-operator");
  await policy(owner, "none");
  const change = await edit(owner, "missing", "Missing pins", "create");
  expect((await latestReview(owner)).impact.hold).toBe("unknownToolPath");
  expect((await post(app, owner, change)).json()).toEqual({
    reason: "unknownToolPath",
  });
});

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
  // The historical Adopt wrote its translation for the new pinned prefixes.
  // Reusing the preceding Version's NSGs would model an actual engine difference.
  const beforeAdopt = await workspace(owner);
  const adoptedTranslation = createTranslationSnapshot(
    ruleBaseSchema.parse({
      ...base,
      zones: [laterZone],
      rules: beforeAdopt.rules,
    }),
    dualStack,
  );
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
        nsgs: JSON.stringify(adoptedTranslation.nsgs),
        usage: JSON.stringify(adoptedTranslation.usage),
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
  const retainedDependency: ToolPath = {
    source: { address: "192.0.2.16/28" },
    destination: { address: "10.0.3.18", managedNsgId: zone.managedNsgId },
    protocol: "tcp",
    port: 443,
  };
  expect((await putPaths(owner, 0, [retainedDependency])).statusCode).toBe(200);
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
  expect((await latestReview(owner)).impact.results).toContainEqual(
    expect.objectContaining({
      path: retainedDependency,
      before: "deny",
      after: "deny",
      status: "safe",
    }),
  );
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
    { source: [anyAddress.id], action: "allow", expiryDate: "2099-03-15" },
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
  await runRuleExpiry(
    db,
    {
      tenantId,
      paths: [
        {
          source: { address: "192.0.2.4" },
          destination: { address: "198.51.100.53" },
          protocol: "udp",
          port: 53,
        },
      ],
    },
    new Date("2099-03-16T00:00:00Z"),
  );
  const expired = await download(7);
  expect(expired.json()).toMatchObject({ generatedNsgs: [nsg] });
  expect((await workspace(owner)).rules).toContainEqual(
    expect.objectContaining({ id: "later-rule", enabled: false }),
  );
  // A retained NSG is still associated. A historical reinstate must honor
  // Tool subnet exclusions at selection and again in the publication transaction.
  const reinstateUrl = "/api/versions/5/revert";
  const observed = onboardingFixture();
  await addOnboardingMembership();
  await saveNetworkRead(db, envId, 1, {
    ...observed,
    subnets: observed.subnets.map((s, i) =>
      i
        ? s
        : {
            ...s,
            id: zone.subnetId,
            reasons: [{ code: "toolSubnet", evidence: zone.subnetId }],
          },
    ),
  });
  expect((await history("5/revert", 7, [zone.id])).json()).toMatchObject({
    reason: "candidateUnavailable",
  });
  await saveNetworkRead(db, envId, 1, observed);
  await restartServer("replica", {
    toolSubnetIds: [zone.subnetId.toUpperCase()],
  });
  expect(
    (await replica.inject({ url: reinstateUrl, cookies: owner })).json(),
  ).toMatchObject({ head: 7, zones: [] });
  expect(
    (
      await replica.inject({
        url: reinstateUrl,
        method: "POST",
        cookies: owner,
        headers: { origin },
        payload: { head: 7, zoneIds: [zone.id] },
      })
    ).json(),
  ).toMatchObject({ reason: "candidateUnavailable" });
  expect((await history("5/revert", 7, [zone.id])).statusCode).toBe(201);
  const reviewed = await latestReview(owner);
  expect(
    (
      await post(replica, owner, {
        ...reviewed.request,
        description: "Onboard the Retired NSG again",
      })
    ).json(),
  ).toEqual({ reason: "candidateUnavailable" });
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

it.each(["unknown membership", "legacy outside /32"])(
  "holds a possible unfiltered private endpoint in Preview, Commit and expiry (%s)",
  async (mode) => {
    const owner = await session("pe-operator");
    await policy(owner, "none");
    const dependency = {
      source: { address: "192.0.2.100" },
      destination: { address: "10.0.0.25", managedNsgId: zone.managedNsgId },
      protocol: "tcp" as const,
      port: 8443,
    };
    const sparse = {
      applicationGatewayV2SubnetIds: [],
      outsideZonePrefixes:
        mode === "legacy outside /32" ? ["10.0.0.25/32"] : [],
      ...(mode === "unknown membership" && {
        subnets: inventory.subnets.map((s) => ({
          ...s,
          privateEndpointNetworkPolicies: "Disabled",
        })),
      }),
    };
    await db
      .updateTable("legacy_version_translation")
      .set({ inventory: JSON.stringify(sparse) })
      .where("version", "=", 0)
      .execute();
    const allow = await edit(owner, "dns", "Allow DNS", "create", {
      action: "allow",
      expiryDate: "2099-03-15",
    });
    expect((await post(app, owner, allow)).statusCode).toBe(201);
    expect((await putPaths(owner, 0, [dependency])).statusCode).toBe(200);
    const request = await edit(owner, "dns", "Disable DNS", "edit", {
      action: "allow",
      enabled: false,
    });
    const { impact } = await latestReview(owner);
    expect(impact).toMatchObject({
      hold: "unknownToolPath",
      results: [
        { status: "safe" },
        {
          path: dependency,
          before: "unknown",
          after: "unknown",
          status: "unverifiable",
        },
      ],
    });
    expect(
      (
        await post(replica, owner, {
          ...request,
          toolPathConfirmation: {
            reviewKey: impact.reviewKey,
            reason: "Unverified",
          },
        })
      ).json(),
    ).toEqual({ reason: "unknownToolPath" });
    await runRuleExpiry(
      db,
      { tenantId, paths: options.paths },
      new Date("2099-03-16T00:00:00Z"),
    );
    expect((await report(owner)).notices).toContainEqual(
      expect.objectContaining({ kind: "held", reason: "unknownToolPath" }),
    );
    expect(
      (await app.inject({ cookies: owner, url: "/api/versions" })).json(),
    ).toHaveLength(2);
    const entries = (
      await app.inject({ cookies: owner, url: "/api/audit-log" })
    ).json<{ entries: AuditEntry[] }>().entries;
    expect(entries).toContainEqual(
      expect.objectContaining({
        action: "holdRuleExpiry",
        kind: "automatic",
        reason: "unknownToolPath",
        result: "pending",
      }),
    );
    expect(entries.some((e) => e.action === "confirmToolPathClosure")).toBe(
      false,
    );
  },
  30000,
);

it("keeps a known unfiltered endpoint usable through onboarding and a later Commit without an NSG ID", async () => {
  const owner = await session("pe-admin");
  await policy(owner, "none");
  const dependency = {
    source: { address: "192.0.2.14" },
    destination: { address: "10.26.2.9" },
    protocol: "tcp" as const,
    port: 443,
  };
  expect((await putPaths(owner, 0, [dependency])).statusCode).toBe(200);
  await db
    .updateTable("environment")
    .set({ resource_group_pattern: "{vnetResourceGroup}" })
    .where("id", "=", envId)
    .execute();
  const observed = onboardingFixture();
  const subnet = observed.subnets[0];
  if (!subnet) throw new Error("Missing fixture subnet");
  subnet.privateEndpointNetworkPolicies = "Disabled";
  subnet.privateEndpointIps = [dependency.destination.address];
  observed.privateEndpointSubnetIds = [subnet.id];
  await addOnboardingMembership();
  await saveNetworkRead(db, envId, 1, observed);
  const query = new URLSearchParams({
    environmentId: envId,
    subnetId: subnet.id,
  });
  const proposal = (
    await app.inject({
      url: "/api/zones/onboarding?" + query.toString(),
      cookies: owner,
    })
  ).json<ZoneProposal>();
  expect(
    (
      await app.inject({
        url: "/api/zones/onboarding",
        method: "POST",
        headers: { origin },
        cookies: owner,
        payload: {
          environmentId: envId,
          subnetId: subnet.id,
          token: proposal.token,
          proposalKey: proposal.proposalKey,
          name: "Shared",
          egressPosture: "strict",
          includeDns: false,
        },
      })
    ).statusCode,
  ).toBe(200);
  const expected = {
    hold: null,
    results: [
      { status: "safe" },
      { path: dependency, before: "allow", after: "allow", status: "safe" },
    ],
  };
  const staged = await latestReview(owner);
  expect(staged.impact).toMatchObject(expected);
  expect(
    (
      await post(app, owner, {
        ...staged.request,
        description: "Onboard shared subnet",
      })
    ).statusCode,
  ).toBe(201);
  const change = await edit(
    owner,
    "unrelated",
    "Unrelated disabled Rule",
    "create",
    { enabled: false },
  );
  expect((await latestReview(owner)).impact).toMatchObject(expected);
  expect((await post(replica, owner, change)).statusCode).toBe(201);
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
  // Another author can retain an old proposal with the original Zone ID.
  const competing = await stageDeploymentZone(
    await session("other-onboarder"),
    envId,
    subnet,
    "Competing Zone",
  );
  expect(competing.added.id).toBe(added.id);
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
  const readDeployment = async (version: number, cookies = owner) =>
    (
      await app.inject({
        url: "/api/deployments/" + envId + "/" + String(version),
        cookies,
      })
    ).json<DeploymentDetail>();
  expect(await readDeployment(1)).toMatchObject({
    status: "queued",
    writes: [],
  });
  const readerId = randomUUID(),
    reader = await session(readerId, false);
  expect(
    (
      await app.inject({
        method: "PUT",
        url: "/api/access/assignments",
        headers: { origin },
        cookies: owner,
        payload: {
          scope: "zone:" + added.id,
          principalId: readerId,
          kind: "user",
          role: "viewer",
        },
      })
    ).statusCode,
  ).toBe(204);
  expect(await readDeployment(1, reader)).toMatchObject({
    status: "queued",
    writes: [],
  });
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
  await expect
    .poll(
      async () => {
        await run();
        return fake.reads.filter((read) => read === "/operations/fixture")
          .length;
      },
      { timeout: 7000 },
    )
    .toBeGreaterThanOrEqual(2);
  fake.control.completed = true;
  await run();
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

  expect(await readDeployment(1)).toMatchObject({
    status: "failed",
    confirmedWrites: 1,
    totalWrites: 2,
    writes: [
      { kind: "createNsg", status: "confirmed", attempts: 1 },
      {
        kind: "associateSubnet",
        status: "failed",
        error: "Drift",
        attempts: 0,
      },
    ],
  });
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
  expect(await readDeployment(2)).toMatchObject({ status: "deployed" });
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
  // A staged retirement still reserves its NSG if the naming inventory lags.
  await db
    .updateTable("environment")
    .set({ nsg_pattern: "nsg-blue" })
    .where("id", "=", envId)
    .execute();
  const neighbor = await app.inject({
    url:
      "/api/zones/onboarding?" +
      new URLSearchParams({
        environmentId: envId,
        subnetId: onboardingVnetId + "/subnets/green",
      }).toString(),
    cookies: owner,
  });
  expect(neighbor.json<ZoneProposal>()).toMatchObject({
    nsgName: "nsg-blue",
    needsNsgName: true,
  });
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
  // The observation can lag the deployed checkpoint. The recorded subnet/NSG
  // pair chooses the same target even if today's naming pattern has changed.
  await db
    .updateTable("environment")
    .set({ nsg_pattern: "different" })
    .where("id", "=", envId)
    .execute();
  const inspect = (subnetId = subnet) =>
    app.inject({
      url:
        "/api/zones/onboarding?" +
        new URLSearchParams({ environmentId: envId, subnetId }).toString(),
      cookies: owner,
    });
  expect((await inspect()).json<ZoneProposal>()).toMatchObject({
    nsgName: "nsg-blue",
    needsNsgName: false,
  });
  await restartServer("replica", { toolSubnetIds: [subnet.toUpperCase()] });
  const overview = await replica.inject({ url: "/api/zones", cookies: owner });
  expect(overview.statusCode).toBe(200);
  expect(overview.json<ZoneOverview[]>().flatMap((e) => e.subnets)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: subnet,
        classification: "retired",
        canOnboard: false,
        reasons: [{ code: "toolSubnet", evidence: subnet }],
      }),
    ]),
  );
  expect(
    (
      await replica.inject({
        url:
          "/api/zones/onboarding?" +
          new URLSearchParams({
            environmentId: envId,
            subnetId: subnet,
          }).toString(),
        cookies: owner,
      })
    ).statusCode,
  ).toBe(409);
  observedSubnet.nsgId = nsg.toUpperCase();
  observed.naming?.nsgIds.push(nsg);
  const other = observed.subnets.find((s) => s.id !== subnet);
  if (!other) throw new Error("Missing second subnet");
  other.nsgId = nsg;
  await saveNetworkRead(db, envId, 1, observed);
  expect((await inspect()).statusCode).toBe(409);
  expect((await inspect(other.id)).statusCode).toBe(409);
  other.nsgId = null;
  observedSubnet.nsgId = nsg + "-different";
  await saveNetworkRead(db, envId, 1, observed);
  expect((await inspect()).statusCode).toBe(409);
  observedSubnet.nsgId = nsg;
  await saveNetworkRead(db, envId, 1, observed);
  const proposal = (await inspect()).json<ZoneProposal>();
  expect(proposal).not.toHaveProperty("existing");
  const rename = await app.inject({
    method: "POST",
    url: "/api/zones/onboarding",
    headers: { origin },
    cookies: owner,
    payload: {
      environmentId: envId,
      subnetId: subnet,
      token: proposal.token,
      proposalKey: proposal.proposalKey,
      name: "Replacement Zone",
      nsgName: "different",
      includeDns: false,
      egressPosture: "strict",
    },
  });
  expect(rename.statusCode).toBe(422);
  const restored = await stageDeploymentZone(
    owner,
    envId,
    subnet,
    "Replacement Zone",
  );
  expect(restored.added.id).not.toBe(added.id);
  expect(restored.added.managedNsgId).toBe(nsg);
  const detail = await app.inject({
    url:
      "/api/change-sets/" +
      restored.request.setId +
      "/previews/" +
      String(restored.request.revision),
    cookies: owner,
  });
  expect(detail.json()).toMatchObject({
    artifact: {
      preview: { associations: [] },
      plan: { writes: [{ kind: "updateNsg", resourceId: nsg }] },
    },
  });
  observedSubnet.reasons.push({ code: "toolSubnet", evidence: subnet });
  await saveNetworkRead(db, envId, 1, observed);
  expect((await post(app, owner, restored.request)).statusCode).toBe(409);
  observedSubnet.reasons = [];
  await saveNetworkRead(db, envId, 1, observed);
  const recommit = await post(app, owner, restored.request);
  expect(recommit.statusCode, recommit.body).toBe(201);
  const beforeReonboard = fake.writes.length;
  await expect
    .poll(
      async () => {
        await run();
        return (await jobs()).at(-1)?.status;
      },
      { timeout: 7500 },
    )
    .toBe("deployed");
  expect(fake.writes.slice(beforeReonboard)).toEqual([nsg]);
  expect(fake.resources.get(nsg)?.tags?.["nsgfw-zone"]).toBe(restored.added.id);
  expect(fake.resources.get(subnet)?.properties.networkSecurityGroup).toEqual({
    id: nsg,
  });
  for (const [index, request] of fake.history.entries()) {
    if (request.method === "PUT")
      expect(fake.history[index - 1]).toEqual({
        id: request.id,
        method: "GET",
      });
  }
}, 60000);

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
    zoneId: added.id,
  };
}
it("closes the physical ARM transport when another replica enters Recovery after a durable send permit", async () => {
  const owner = await armSession();
  const { fake, request, id, access } = await onboard(owner, "Recovery");
  expect((await post(app, owner, request)).statusCode).toBe(201);
  const adapter = deploymentArm(
    fakeCredential,
    sharedReadBudget(db),
    fake.transport,
  );
  let activation: number | undefined;
  const runner = armDeploymentJobs(db, tenantId, access, {
    ...adapter,
    write: (resource, live, target, permit, gate) =>
      adapter.write(
        resource,
        live,
        target,
        async () => {
          if (typeof permit !== "function")
            throw Error("Expected durable permit");
          const deadline = await permit();
          const response = await replica.inject({
            url: "/api/instance/recovery",
            method: "POST",
            cookies: owner,
            headers: { origin },
            payload: { reason: "Mid-dispatch restore drill" },
          });
          activation = response.statusCode;
          return deadline;
        },
        gate,
      ),
  });
  await runner.deploy(tenantId, id);
  expect(activation).toBe(204);
  expect(fake.writes).toEqual([]);
  await runner.deploy(tenantId, id);
  expect(fake.history.filter((r) => r.method !== "GET")).toEqual([]);
});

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
    settle_from: Date | null;
    write_order_recorded: boolean;
    write_order_cycle: WriteEdge[] | null;
    prechecked: boolean;
    precheck_due_at: Date | null;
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
    legacy_settle: { seconds: number; confirmedAt: string } | null;
    region: string | null;
    precheck_denied: boolean;
  };
}>();
const verificationId = randomUUID();
async function armSession() {
  const owner = await session(verificationId);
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
  "Written resource differs from the requested fields.",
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
    fake.control.loseResponse =
      issue !== "Written resource differs from the requested fields.";
    // First reconcile a lost create acknowledgement. Rebuild the worker on each sweep.
    const run = () =>
      armDeploymentJobs(
        db,
        tenantId,
        deploymentAccess(),
        deploymentArm(fakeCredential, sharedReadBudget(db), fake.transport),
      ).deploy(tenantId, id);
    if (issue === "Written resource differs from the requested fields.") {
      const arm = deploymentArm(
        fakeCredential,
        sharedReadBudget(db),
        fake.transport,
      );
      const read = vi.fn<Parameters<typeof policyPrecheck>[0]>((url) => {
        if (url.pathname.endsWith("/policyExemptions"))
          return Promise.resolve({ value: [] });
        if (url.pathname.endsWith("/checkPolicyRestrictions"))
          return Promise.resolve({
            fieldRestrictions: [
              {
                field: "tags.capacity",
                restrictions: [
                  {
                    policy: {
                      policyAssignmentId:
                        "/providers/Microsoft.Authorization/policyAssignments/capacity",
                    },
                    policyEffect: "Modify",
                    reason: "Capacity tag required.",
                  },
                ],
              },
            ],
          });
        return Promise.resolve({ properties: { displayName: "Capacity tag" } });
      });
      await armDeploymentJobs(
        db,
        tenantId,
        deploymentAccess(),
        arm,
        policyGate(policyPrecheck(read, arm)),
      ).deploy(tenantId, id);
      expect(
        read.mock.calls.filter(([url]) =>
          url.pathname.endsWith("/checkPolicyRestrictions"),
        ),
      ).toHaveLength(2);
    } else await worker.deploy(tenantId, id);
    const nsg = fake.writes[0];
    if (!nsg) throw new Error("Expected first NSG write.");
    if (issue === "Written resource differs from the requested fields.") {
      const policy = fake.resources.get(nsg);
      if (!policy) throw new Error("Missing written NSG.");
      policy.properties.securityRules = [];
    }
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
    // The writes come with the status, so a timeout names what the Deployment waits for.
    await expect
      .poll(
        async () => {
          await run();
          const job = await jobFor(id);
          return {
            status: job.status,
            error: job.error,
            writes: await deployments
              .selectFrom("arm_resource_write")
              .select(["id", "status", "error"])
              .where("environment_id", "=", id)
              .orderBy("id")
              .execute(),
          };
        },
        { timeout: 7000 },
      )
      .toMatchObject({
        status: issue.endsWith("recovery") ? "deployed" : "failed",
      });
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
      if (issue === "Written resource differs from the requested fields.") {
        const detail = await app.inject({
          url: "/api/deployments/" + id + "/1",
          cookies: owner,
        });
        expect(detail.statusCode).toBe(200);
        const failed = detail
          .json<{
            writes: {
              resourceId: string;
              status: string;
              error: string | null;
            }[];
          }>()
          .writes.find((w) => w.resourceId === nsg);
        expect(failed).toMatchObject({
          status: "failed",
          error: "Written resource differs from the requested fields.",
        });
      }
      if (issue === "ETag" || issue === "412")
        expect(live.properties.routeTable).toEqual({ id: "concurrent-route" });
    }
  },
  20000,
);

it("withholds in-flight Policy evidence when the owner removes the selected co-editor", async () => {
  await sql`update instance_commit_policy set sharing_enabled=true`.execute(db);
  const owner = await session(randomUUID()),
    editorId = randomUUID(),
    editor = await session(editorId, false);
  await db.deleteFrom("rule_base_value").execute();
  await db.deleteFrom("deployed_state").execute();
  const { id, request } = await onboard(owner, "Shared policy");
  const grant = await app.inject({
    url: "/api/access/assignments",
    method: "PUT",
    cookies: owner,
    headers: { origin },
    payload: {
      scope: "environment:" + id,
      principalId: editorId,
      kind: "user",
      role: "editor",
    },
  });
  expect(grant.statusCode).toBe(204);
  const share = "/api/change-sets/" + request.setId + "/co-editors/" + editorId;
  async function change(
    cookies: Cookies,
    url: string,
    method: "PUT" | "DELETE",
  ) {
    const { token } = (
      await app.inject({ url: "/api/change-sets", cookies })
    ).json<{ token: string }>();
    expect(
      (
        await app.inject({
          url,
          cookies,
          headers: { origin },
          method,
          payload: { token },
        })
      ).statusCode,
    ).toBe(204);
  }
  await change(owner, share, "PUT");
  await change(editor, "/api/change-sets/" + request.setId + "/current", "PUT");
  let checked = false;
  await restartServer("replica", {
    checkPlannedPolicies: async (writes) => {
      await change(owner, share, "DELETE");
      checked = true;
      return {
        blocked: true,
        findings: writes.map((w) => ({
          resourceId: w.resourceId,
          effect: "Deny",
          assignmentId: "private-policy",
          displayName: "private-name",
          reason: "private-reason",
          ruleName: null,
        })),
      };
    },
  });
  const res = await replica.inject({
    url:
      "/api/change-sets/" +
      request.setId +
      "/previews/" +
      String(request.revision) +
      "/policy-check",
    method: "POST",
    cookies: editor,
    headers: { origin },
  });
  expect(checked).toBe(true);
  expect(res.statusCode).toBe(403);
  expect(res.body).toBe("");
});
it("returns only scoped resource and effect to an Environment editor", async () => {
  const user = randomUUID();
  const admin = await session(user);
  await db.deleteFrom("rule_base_value").execute();
  await db.deleteFrom("deployed_state").execute();
  const { id, request, subnet } = await onboard(
    admin,
    "Policy scoped evidence",
  );
  const assignment = await app.inject({
    url: "/api/access/assignments",
    method: "PUT",
    cookies: admin,
    headers: { origin },
    payload: {
      scope: "environment:" + id,
      principalId: user,
      kind: "user",
      role: "editor",
    },
  });
  expect(assignment.statusCode, assignment.body).toBe(204);
  const cookies = await session(user, false);
  const findings = [
    {
      resourceId: subnet,
      effect: "Deny",
      ruleName: "private-rule",
      displayName: "private-name",
      assignmentId: "private-assignment",
      reason: "private-reason",
    },
  ];
  await restartServer("replica", {
    checkPlannedPolicies: () => Promise.resolve({ blocked: true, findings }),
  });
  const path =
    "/api/change-sets/" +
    request.setId +
    "/previews/" +
    String(request.revision) +
    "/policy-check";
  const response = await replica.inject({
    url: path,
    method: "POST",
    cookies,
    headers: { origin },
  });
  expect(response.statusCode, response.body).toBe(200);
  // An editor who may not waive gets neither the details nor the keys.
  expect(response.json()).toEqual({
    blocked: true,
    canWaive: false,
    findings: [{ resourceId: subnet, effect: "Deny" }],
  });
});

it.each(["environment", "session"])(
  "discards Policy evidence after %s revocation during the REST pre-check",
  async (revoked) => {
    const owner = await armSession();
    const { id, request } = await onboard(owner, "Policy scope recheck");
    let reads = 0;
    await restartServer("replica", {
      checkPlannedPolicies: async (writes) => {
        reads += writes.length;
        if (revoked === "session")
          await db
            .deleteFrom("auth_session")
            .where("tenant_id", "=", tenantId)
            .where("object_id", "=", verificationId)
            .execute();
        else
          await db
            .updateTable("environment")
            .set({ inventory: "unreadable" })
            .where("id", "=", id)
            .execute();
        return {
          blocked: true,
          findings: writes.map((w) => ({
            resourceId: w.resourceId,
            assignmentId: "private-assignment",
            displayName: "private-name",
            reason: "private-reason",
            effect: "Deny",
            ruleName: null,
          })),
        };
      },
    });
    const res = await replica.inject({
      method: "POST",
      headers: { origin },
      cookies: owner,
      url:
        "/api/change-sets/" +
        request.setId +
        "/previews/" +
        String(request.revision) +
        "/policy-check",
    });
    expect(reads).toBe(2);
    expect(res.statusCode).toBe(403);
    expect(res.body).not.toContain("private");
  },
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
  const queued = await get(scoped);
  expect(queued.status).toBe(200);
  expect(await queued.json()).toMatchObject({
    environmentId: id,
    status: "queued",
    writes: [],
    canRetry: false,
  });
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
        status: "pending",
        error: null,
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
  // Resolve the external writer before retry, including during the fresh quota check.
  fake.transport.sendRequest = send;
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
        workerData: {
          url: address.href,
          tenant: tenantId,
          env: id,
          leaseMs: 6000,
        },
      },
    );
    try {
      const [step] = (await once(interrupted, "message")) as [ArmWrite];
      const original = await held();
      expect(original.owner).toBeTruthy();
      await worker.deploy(tenantId, id);
      expect(fake.history).toEqual([]);
      await expect
        .poll(
          async () => {
            const current = await held();
            expect(current.owner).toBe(original.owner);
            return current.expires_at.getTime();
          },
          { timeout: 5000 },
        )
        .toBeGreaterThan(original.expires_at.getTime());
      const target = step.target;
      if (target?.kind !== "nsg") throw new Error("Expected create NSG");
      if (outcome !== "previous") {
        const tags: Record<string, string> = {};
        for (const [key, value] of Object.entries(target.tags)) {
          if (typeof value !== "string")
            throw new TypeError("Expected a string ARM tag");
          tags[key] = value;
        }
        fake.resources.set(step.resource_id, {
          id: step.resource_id,
          etag: '"written"',
          location: target.location ?? "eastus",
          tags,
          properties: {
            provisioningState: "Succeeded",
            flushConnection: target.flushConnection,
            securityRules: outcome === "target" ? target.rules : [],
          },
        });
      }
      // Keep the Drift worker alive to test that its result is fenced after takeover.
      if (outcome !== "drift") {
        await interrupted.terminate();
        expect((await held()).owner).toBe(original.owner);
        await lease
          .updateTable("arm_environment_lease")
          .set({
            expires_at: sql<Date>`clock_timestamp() + interval '1 minute'`,
          })
          .where("environment_id", "=", id)
          .execute();
        await worker.deploy(tenantId, id);
        expect(fake.history).toEqual([]);
      }
      // Control when the lease expires independently of worker shutdown latency.
      await lease
        .updateTable("arm_environment_lease")
        .set({ expires_at: new Date(0) })
        .where("environment_id", "=", id)
        .execute();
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
        // JavaScript cuts both timestamps to milliseconds.
      ).toBeGreaterThanOrEqual(314999);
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
              message:
                "The request was denied by policy. Authorization: Bearer fixture-secret-token",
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
    error:
      "ARM HTTP 403 RequestDisallowedByPolicy · The request was denied by policy",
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
  const queued = await app.inject({ url: path, cookies });
  expect(queued.json()).toMatchObject({ retryQueued: true, canRetry: false });
  expect(
    (await retry("?" + new URLSearchParams({ writeId: denied.id }).toString()))
      .statusCode,
  ).toBe(409);
  fake.transport.sendRequest = send;
  await settle();
  const recovered = await app.inject({ url: path, cookies });
  expect(recovered.body).not.toContain("fixture-secret-token");
  expect(
    recovered.json<DeploymentDetail>().writes.find((w) => w.id === denied.id),
  ).toMatchObject({
    status: "confirmed",
    error: null,
    canRetry: false,
    attempts: 2,
    lastError:
      "ARM HTTP 403 RequestDisallowedByPolicy · The request was denied by policy",
  });
  expect(fake.writes).toEqual([added.managedNsgId, green]);
  expect(
    (await app.inject({ url: path, cookies: owner })).json(),
  ).toMatchObject({ status: "failed", canRetry: true });
}, 30000);

it.each(["terminal", "lagging-target", "lagging-previous"] as const)(
  "reconciles an acknowledged subnet write after a long outage (%s)",
  async (monitor) => {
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
    // A competing actor may have updated an unowned field and changed the ETag.
    fake.control.completed = monitor === "terminal";
    previous.etag = '"after-outage"';
    previous.properties.routeTable = { id: "after-outage" };
    if (monitor !== "lagging-target") fake.resources.set(subnet, previous);
    const afterCrash = fake.history.length;
    await expect
      .poll(
        async () => {
          await worker.deploy(tenantId, id);
          return (await jobFor(id)).status;
        },
        { timeout: 9000 },
      )
      .toBe(monitor === "lagging-previous" ? "failed" : "deployed");
    expect(fake.history[afterCrash]).toEqual({ method: "GET", id: subnet });
    expect(fake.writes.filter((w) => w === subnet)).toHaveLength(
      monitor === "terminal" ? 2 : 1,
    );
    expect(fake.writes.filter((w) => w !== subnet)).toHaveLength(1);
    if (monitor !== "lagging-target")
      expect(fake.resources.get(subnet)?.properties.routeTable).toEqual({
        id: "after-outage",
      });
  },
  18000,
);
async function deploymentViewer(admin: Cookies, environmentId: string) {
  const person = randomUUID();
  const viewer = await session(person, false);
  const assignment = await app.inject({
    method: "PUT",
    url: "/api/access/assignments",
    cookies: admin,
    headers: { origin },
    payload: {
      scope: "environment:" + environmentId,
      kind: "user",
      principalId: person,
      role: "viewer",
    },
  });
  expect(assignment.statusCode).toBe(204);
  return viewer;
}

// Example 11 of the planner's worked examples, through a real edit, preview,
// publication and the normal ARM worker. Subscribe both NSGs to the mock only.
async function crossingDeployment(
  cycle = false,
  peerEnvironment?: string,
  independent = false,
  writeNetworkObservation = saveNetworkRead,
) {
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
  const side = {
    ...api,
    id: "side",
    name: "Side",
    prefixes: ["10.0.3.0/24"],
    subnetId: api.subnetId.replace(/api$/, "side"),
    managedNsgId: api.managedNsgId.replace(/api$/, "side"),
  };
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
    zones: independent ? [web, api, side] : [web, api],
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
      await writeNetworkObservation(db, z.environmentId, 1, {
        vnets: peerVnets.filter((v) => v.id === z.vnetId),
        subnets: initial.zones
          .filter((subnet) => subnet.environmentId === z.environmentId)
          .map((subnet) => ({
            id: subnet.subnetId,
            vnetId: subnet.vnetId,
            name: subnet.id,
            region: "eastus",
            prefixes: subnet.prefixes,
            nsgId: subnet.managedNsgId,
            privateEndpointNetworkPolicies: "Enabled",
            privateEndpointIps: [],
            reasons: [],
          })),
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
        environment_id: id === web.managedNsgId ? envId : api.environmentId,
        kind: "nsg",
        resource_id: id,
        value: JSON.stringify(
          id === side.managedNsgId
            ? { ...value, zoneId: "former-side" }
            : value,
        ),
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
        environment_id: id === web.subnetId ? envId : api.environmentId,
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
  const makeWorker = (policy?: DeploymentPrecheck) =>
    armDeploymentJobs(
      db,
      tenantId,
      deploymentAccess(),
      deploymentArm(fakeCredential, sharedReadBudget(db), fake.transport),
      policy,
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
    sideId: side.managedNsgId,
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
  const group = randomUUID();
  expect(
    (
      await app.inject({
        url: "/api/access/assignments",
        method: "PUT",
        cookies: owner,
        headers: { origin },
        payload: {
          kind: "group",
          principalId: group,
          scope: "zone:web",
          role: "editor",
        },
      })
    ).statusCode,
  ).toBe(204);
  await sql`update auth_session set instance_admin=false,group_ids=array[${group}],group_checked_at=clock_timestamp()
    where tenant_id=${tenantId} and object_id=${verificationId}`.execute(db);
  const limited = await post(app, owner, request);
  expect(limited.statusCode).toBe(409);
  expect(limited.json()).toEqual({ reason: "notOrderable", cycle: [] });
  expect(
    await deployments.selectFrom("arm_deployment").selectAll().execute(),
  ).toEqual([]);
}, 20000);

it("holds the opening write behind a failed closer with its error and Crossing flow", async () => {
  const { owner, request, fake, makeWorker, closingId, openingId, waiting } =
    await crossingDeployment();
  await setCrossingSettle(owner, 7);
  expect((await post(app, owner, request)).statusCode).toBe(201);
  await setCrossingSettle(owner, 11); // V1 keeps the seven seconds recorded at Commit.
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
  const detail = await app.inject({
    url: "/api/deployments/" + envId + "/1",
    cookies: owner,
  });
  expect(detail.statusCode).toBe(200);
  expect(
    detail
      .json<DeploymentDetail>()
      .writes.find((w) => w.resourceId === openingId)?.waits,
  ).toMatchObject([
    {
      resourceId: closingId,
      version: 1,
      kind: "settle",
      seconds: 7,
      error: "Missing or invalid ARM resource ETag.",
      readyAt: null,
      crossings: [
        { sourceZone: "web", destinationZone: "api", destinationPort: 22 },
      ],
    },
  ]);
  expect(
    await armWriteWaits(db, randomUUID(), envId, 1, ["nsg:" + openingId]),
  ).toEqual([]);
}, 20000);

it("keeps the active wait visible to the peer Viewer without disclosing the closer or its flow", async () => {
  const peer = randomUUID();
  const {
    owner,
    request,
    makeWorker,
    fake,
    closingId,
    openingId,
    restoreBaseline,
  } = await crossingDeployment(false, peer);
  expect((await post(app, owner, request)).statusCode).toBe(201);
  await restoreBaseline();
  const live = fake.resources.get(closingId);
  assert.isDefined(live);
  delete live.etag;
  const worker = makeWorker();
  await worker.deploy(tenantId, envId);
  await worker.deploy(tenantId, peer);
  const viewer = await deploymentViewer(owner, peer);
  const get = (cookies: Cookies) =>
    app.inject({ url: "/api/deployments/" + peer + "/1", cookies });
  const scoped = await get(viewer);
  expect(scoped.statusCode).toBe(200);
  const read = (response: typeof scoped) =>
    response
      .json<DeploymentDetail>()
      .writes.find((w) => w.resourceId === openingId);
  expect(scoped.json<DeploymentDetail>().status).toBe("waiting");
  const lease = await sql<{
    owner: string | null;
  }>`select owner from arm_environment_lease where environment_id=${peer}`.execute(
    db,
  );
  expect(lease.rows[0]?.owner).toBeNull();
  expect((await worker.due()).map((e) => e.id)).not.toContain(peer);
  expect(read(scoped)?.waits).toMatchObject([
    {
      resourceId: null,
      version: null,
      seconds: 10,
      kind: "settle",
      error: null,
      crossings: [],
    },
  ]);
  expect(scoped.body).not.toContain(closingId);
  const reverse = async (cookies: Cookies) =>
    (
      await app.inject({ url: `/api/deployments/${envId}/1`, cookies })
    ).json<DeploymentDetail>();
  expect((await reverse(owner)).writes[0]?.waitingWrites).toEqual([
    { resourceId: openingId, environmentId: peer, version: 1 },
  ]);
  const closerViewer = await deploymentViewer(owner, envId);
  expect((await reverse(closerViewer)).writes[0]?.waitingWrites).toEqual([]);

  expect(scoped.body).not.toContain("ETag");
  expect(read(await get(owner))?.waits).toMatchObject([
    {
      resourceId: closingId,
      version: 1,
      error: "Missing or invalid ARM resource ETag.",
      crossings: [{ destinationPort: 22 }],
    },
  ]);
  expect(
    (
      await app.inject({
        url: "/api/deployments/" + envId + "/1",
        cookies: viewer,
      })
    ).statusCode,
  ).toBe(404);
}, 20000);

it("adds a newly discovered V2 peer edge to a still-unwritten V1 opener", async () => {
  const peer = randomUUID();
  const {
    owner,
    request,
    makeWorker,
    fake,
    openingId,
    closingId,
    restoreBaseline,
  } = await crossingDeployment(false, peer);
  expect((await post(app, owner, request)).statusCode).toBe(201);
  const deferred = makeWorker(() =>
    Promise.reject(new AzureReadDeferred("Policy read deferred.", 250)),
  );
  await deferred.deploy(tenantId, peer);
  const detail = async () =>
    (
      await app.inject({ cookies: owner, url: `/api/deployments/${peer}/1` })
    ).json<DeploymentDetail>();
  expect((await detail()).writes).toMatchObject([
    { resourceId: openingId, status: "pending", dependencies: [] },
  ]);
  await restoreBaseline();
  const next = await edit(owner, "web-local", "Local RDP", "create", {
    source: ["web"],
    destination: ["vnet"],
    service: ["rdp"],
    action: "allow",
  });
  expect((await post(app, owner, next)).statusCode).toBe(201);
  await makeWorker().deploy(tenantId, peer);
  expect(await detail()).toMatchObject({
    status: "waiting",
    version: 1,
    planVersion: 2,
    writes: [
      {
        resourceId: openingId,
        waits: [{ resourceId: closingId, environmentId: envId, readyAt: null }],
      },
    ],
  });
  expect(fake.writes).toEqual([]);
}, 15000);

for (const from031 of [false, true]) {
  it.runIf(!from031 || !!process.env.NSGFW_031_ROOT)(
    `repairs independent Drift while a peer is parked, then retries the closer (${from031 ? "031 upgrade" : "032"})`,
    { meta: { from031 }, timeout: 30000 },
    async () => {
      const peer = randomUUID();
      // Seed the observation with the writer shipped for the pre-upgrade schema.
      const writeNetworkObservation = from031
        ? (
            (await import(
              previous031Module("packages/db/dist/network-inventory.js")
            )) as { saveNetworkRead: typeof saveNetworkRead }
          ).saveNetworkRead
        : saveNetworkRead;
      const {
        owner,
        request,
        fake,
        closingId,
        openingId,
        sideId,
        restoreBaseline,
      } = await crossingDeployment(false, peer, true, writeNetworkObservation);
      await setCrossingSettle(owner, 2);
      expect((await post(app, owner, request)).statusCode).toBe(201);
      await restoreBaseline();
      await sql`update environment set automatic_overwrite=true where id=${peer}`.execute(
        db,
      );
      const closer = fake.resources.get(closingId);
      assert.isDefined(closer);
      delete closer.etag;
      fake.control.synchronous = true;
      const makeWorker = (database: typeof db, create = armDeploymentJobs) =>
        create(
          database,
          tenantId,
          deploymentAccess(),
          deploymentArm(
            fakeCredential,
            sharedReadBudget(database),
            fake.transport,
          ),
        );
      await withDriftRoles(async (api, worker) => {
        const previous = from031
          ? (
              (await import(
                previous031Module("apps/server/dist/arm-deployment.js")
              )) as { armDeploymentJobs: typeof armDeploymentJobs }
            ).armDeploymentJobs
          : armDeploymentJobs;
        const first = makeWorker(worker, previous);
        await first.deploy(tenantId, envId);
        await expect
          .poll(async () => {
            await first.deploy(tenantId, peer);
            return (
              await sql`select from arm_resource_write where resource_id=${sideId} and status='confirmed'`.execute(
                db,
              )
            ).rows.length;
          })
          .toBe(1);
        expect(fake.writes).toEqual([sideId]);
        if (from031) {
          expect((await jobFor(peer)).status).toBe("running");
          expect(
            (
              await sql`select from arm_resource_write where id=${"nsg:" + openingId} and status='pending' and dependencies @> ${JSON.stringify([{ id: "nsg:" + closingId }])}::jsonb`.execute(
                db,
              )
            ).rows,
          ).toHaveLength(1);
          await migrate(db);
          expect(
            (
              await sql`select from deployed_state s join arm_resource_write w on s.resource_id=w.resource_id and s.confirmed_at=w.confirmed_at where s.resource_id=${sideId}`.execute(
                worker,
              )
            ).rows,
          ).toHaveLength(1);
          await first.deploy(tenantId, peer);
          expect((await jobFor(peer)).status).toBe("running");
        }
        const jobs = makeWorker(worker);
        await jobs.deploy(tenantId, peer);
        expect((await jobFor(peer)).status).toBe("waiting");
        const side = fake.resources.get(sideId);
        assert.isDefined(side?.tags);
        delete side.tags["nsgfw-zone"];
        const baseline = (
          await db
            .selectFrom("deployed_state")
            .select("arm_state")
            .where("resource_id", "=", sideId)
            .executeTakeFirstOrThrow()
        ).arm_state;
        assert.isDefined(baseline);
        if (!baseline) throw Error("Missing NSG readback");
        const differences = armDifferences(side, baseline);
        expect(differences.map((d) => d.field)).toEqual(["tags/nsgfw-zone"]);
        const stamp = new Date().toISOString();
        await sql`insert into drift_check(environment_id,attempted_at,unavailable) values(${peer},${stamp},false)`.execute(
          db,
        );
        await sql`insert into resource_drift(environment_id,kind,resource_id,baseline,differences,detected_at,checked_at,source)
          values(${peer},'nsg',${sideId},${JSON.stringify(baseline)}::jsonb,${JSON.stringify(differences)}::jsonb,${stamp},${stamp},'reconcile')`.execute(
          db,
        );
        expect(
          await requestOverwrite(worker, tenantId, null, {
            environmentId: peer,
            resourceId: sideId,
            checkedAt: stamp,
          }),
        ).toBe(202);
        expect((await jobs.due()).map((e) => e.id)).toContain(peer);
        await expect
          .poll(async () => {
            await jobs.deploy(tenantId, peer);
            return (
              await sql`select from arm_resource_write where environment_id=${peer} and id like 'overwrite/%' and status='confirmed'`.execute(
                worker,
              )
            ).rows.length;
          })
          .toBe(1);
        expect(fake.writes).toEqual([sideId, sideId]);
        expect(await jobFor(peer)).toMatchObject({
          status: "waiting",
          version: 1,
        });
        expect((await jobs.due()).map((e) => e.id)).not.toContain(peer);
        expect(
          (
            await sql`select owner from arm_environment_lease where environment_id=${peer}`.execute(
              worker,
            )
          ).rows,
        ).toEqual([{ owner: null }]);
        const scoped = await deploymentViewer(owner, peer);
        const runtime = await buildAppServer(undefined, {
          ...options,
          db: api,
        });
        try {
          const view = await runtime.inject({
            cookies: scoped,
            url: `/api/deployments/${peer}/1`,
          });
          expect(view.statusCode, view.body).toBe(200);
          expect(view.body).not.toContain(closingId);
          expect(
            view
              .json<DeploymentDetail>()
              .writes.find((w) => w.resourceId === openingId)?.waits,
          ).toMatchObject([{ resourceId: null, error: null }]);
          closer.etag = '"repaired"';
          const retry = await runtime.inject({
            method: "POST",
            url: `/api/deployments/${envId}/1/retry`,
            cookies: owner,
            headers: { origin },
          });
          expect(retry.statusCode, retry.body).toBe(202);
          await expect
            .poll(async () => {
              await jobs.deploy(tenantId, envId);
              return (await jobFor(envId)).status;
            })
            .toBe("deployed");
          const restart = makeWorker(worker);
          const resumed = Date.now();
          await restart.deploy(tenantId, peer);
          const wait = await armWriteWaits(worker, tenantId, peer, 1, [
            "nsg:" + openingId,
          ]);
          expect(wait[0]?.readyAt?.getTime()).toBeGreaterThanOrEqual(
            resumed + 2000,
          );
          expect(fake.writes).not.toContain(openingId);
          await expect
            .poll(
              async () => {
                await restart.deploy(tenantId, peer);
                return (await jobFor(peer)).status;
              },
              { timeout: 7000 },
            )
            .toBe("deployed");
          expect(fake.writes.filter((id) => id === openingId)).toHaveLength(1);
        } finally {
          await runtime.close();
        }
      }, from031);
    },
  );
}

it("keeps the waiting opener on V1 when V2 supersedes the failed closer and resumes after the pinned Settle time", async () => {
  const peer = randomUUID();
  const {
    owner,
    request,
    makeWorker,
    fake,
    closingId,
    openingId,
    restoreBaseline,
  } = await crossingDeployment(false, peer);
  await setCrossingSettle(owner, 2);
  expect((await post(app, owner, request)).statusCode).toBe(201);
  await restoreBaseline();
  const live = fake.resources.get(closingId);
  assert.isDefined(live);
  delete live.etag;
  const worker = makeWorker();
  await worker.deploy(tenantId, envId);
  await worker.deploy(tenantId, peer);
  expect((await jobFor(peer)).status).toBe("waiting");
  const next = await edit(owner, "web-local", "Web local", "create", {
    source: ["web"],
    destination: ["vnet"],
    service: ["rdp"],
    action: "allow",
  });
  expect((await post(app, owner, next)).statusCode).toBe(201);
  await worker.deploy(tenantId, peer);
  const detail = async () =>
    (
      await app.inject({ cookies: owner, url: `/api/deployments/${peer}/1` })
    ).json<DeploymentDetail>();
  expect(await detail()).toMatchObject({
    version: 1,
    planVersion: 2,
    status: "waiting",
  });
  expect((await jobFor(peer)).version).toBe(1);
  // A failed attempt in the successor still cannot release the opener.
  await worker.deploy(tenantId, envId);
  expect(await jobFor(envId)).toMatchObject({ version: 2, status: "failed" });
  expect((await detail()).writes[0]?.waits).toMatchObject([
    { resourceId: closingId, version: 2, readyAt: null },
  ]);
  expect((await worker.due()).map((row) => row.id)).not.toContain(peer);
  live.etag = '"repaired"';
  fake.control.synchronous = true;
  expect(
    (
      await app.inject({
        method: "POST",
        cookies: owner,
        headers: { origin },
        url: `/api/deployments/${envId}/2/retry`,
      })
    ).statusCode,
  ).toBe(202);
  await expect
    .poll(
      async () => {
        await worker.deploy(tenantId, envId);
        return (await jobFor(envId)).status;
      },
      { timeout: 5000 },
    )
    .toBe("deployed");
  expect((await worker.due()).map((row) => row.id)).toContain(peer);
  const restart = makeWorker();
  const resumedAt = Date.now();
  await restart.deploy(tenantId, peer);
  const after = await detail();
  expect(after.status).toBe("running");
  expect(
    Date.parse(after.writes[0]?.waits?.[0]?.readyAt ?? ""),
  ).toBeGreaterThanOrEqual(resumedAt + 2000);
  expect(fake.writes).not.toContain(openingId);
  await expect
    .poll(
      async () => {
        await restart.deploy(tenantId, peer);
        return (await jobFor(peer)).status;
      },
      { timeout: 7000 },
    )
    .toBe("deployed");
  expect(fake.writes.filter((id) => id === openingId)).toHaveLength(1);
}, 30000);

it("reports an independent local failure while a sibling write still waits for its peer", async () => {
  const peer = randomUUID();
  const {
    owner,
    request,
    makeWorker,
    fake,
    sideId,
    openingId,
    restoreBaseline,
  } = await crossingDeployment(false, peer, true);
  expect((await post(app, owner, request)).statusCode).toBe(201);
  await restoreBaseline();
  const live = fake.resources.get(sideId);
  assert.isDefined(live);
  delete live.etag;
  await makeWorker().deploy(tenantId, peer);
  expect(await jobFor(peer)).toMatchObject({
    status: "failed",
    error: "Missing or invalid ARM resource ETag.",
  });
  expect(
    (await armWriteWaits(db, tenantId, peer, 1, ["nsg:" + openingId]))[0]
      ?.readyAt,
  ).toBeNull();
  expect(fake.writes).toEqual([]);
}, 15000);

async function expectPublishedNsg(
  worker: typeof db,
  resources: ReturnType<typeof deploymentFixture>["resources"],
  resourceId: string,
  version: number,
) {
  const { arm_state: checkpoint } = await worker
    .selectFrom("deployed_state")
    .select("arm_state")
    .where("resource_id", "=", resourceId)
    .executeTakeFirstOrThrow();
  if (checkpoint?.kind !== "nsg") throw Error("Missing confirmed NSG");
  const { nsgs } = await worker
    .selectFrom("version_translation")
    .select("nsgs")
    .where("version", "=", version)
    .executeTakeFirstOrThrow();
  const policy = nsgs.find((n) => n.managedNsgId === resourceId);
  assert.isDefined(policy);
  expect(checkpoint.rules).toEqual(armSecurityRules(policy));
  expect(checkpoint.tags["nsgfw-version"]).toBe(String(version));
  const live = resources.get(resourceId);
  assert.isDefined(live);
  expect(armDifferences(live, checkpoint)).toEqual([]);
}

it("deploys the V2 closer while an unrelated NSG PUT is in flight in the opener's Environment", async () => {
  const peer = randomUUID();
  const {
    owner,
    request,
    fake,
    closingId,
    openingId,
    sideId,
    restoreBaseline,
  } = await crossingDeployment(false, peer, true);
  await setCrossingSettle(owner, 1);
  expect((await post(app, owner, request)).statusCode).toBe(201);
  await restoreBaseline();
  await withDriftRoles(async (api, worker) => {
    const jobs = armDeploymentJobs(
      worker,
      tenantId,
      deploymentAccess(),
      deploymentArm(fakeCredential, sharedReadBudget(worker), fake.transport),
    );
    const runtime = await buildAppServer(undefined, { ...options, db: api });
    try {
      await jobs.deploy(tenantId, peer);
      expect(fake.writes).toEqual([sideId]);
      const next = await edit(owner, "web-local", "Web local", "create", {
        source: ["web"],
        destination: ["vnet"],
        service: ["rdp"],
        action: "allow",
      });
      expect((await post(app, owner, next)).statusCode).toBe(201);
      await jobs.deploy(tenantId, envId);
      expect(fake.writes).toEqual([sideId, closingId]);
      const detail = async (env: string, version: number) => {
        const res = await runtime.inject({
          url: `/api/deployments/${env}/${String(version)}`,
          cookies: owner,
        });
        expect(res.statusCode, res.body).toBe(200);
        return res.json<DeploymentDetail>();
      };
      expect((await detail(peer, 1)).writes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ resourceId: sideId, status: "inflight" }),
          expect.objectContaining({ resourceId: openingId, status: "pending" }),
        ]),
      );
      expect(await detail(envId, 2)).toMatchObject({
        status: "running",
        writes: [{ resourceId: closingId, status: "inflight" }],
      });
      fake.control.completed = true;
      await expect
        .poll(
          async () => {
            await jobs.deploy(tenantId, envId);
            return (await detail(envId, 2)).status;
          },
          { timeout: 7000 },
        )
        .toBe("deployed");
      await expect
        .poll(
          async () => {
            await jobs.deploy(tenantId, peer);
            return (await detail(peer, 1)).status;
          },
          { timeout: 7000 },
        )
        .toBe("deployed");
      await expectPublishedNsg(worker, fake.resources, closingId, 2);
      await expectPublishedNsg(worker, fake.resources, openingId, 1);
      expect(fake.writes).toEqual([sideId, closingId, openingId]);
    } finally {
      await runtime.close();
    }
  });
}, 30000);

async function verifyParkedOverwrite(
  outcome: "success" | "retry" | "changed evidence",
) {
  const retry = outcome !== "success";
  const peer = randomUUID();
  const {
    owner,
    request,
    fake,
    closingId,
    openingId,
    sideId,
    restoreBaseline,
  } = await crossingDeployment(false, peer, true);
  await setCrossingSettle(owner, 1, 3);
  expect((await post(app, owner, request)).statusCode).toBe(201);
  await restoreBaseline();
  await withDriftRoles(async (api, worker) => {
    const jobs = armDeploymentJobs(
      worker,
      tenantId,
      deploymentAccess(),
      deploymentArm(fakeCredential, sharedReadBudget(worker), fake.transport),
    );
    const runtime = await buildAppServer(undefined, { ...options, db: api });
    try {
      fake.control.synchronous = true;
      await expect
        .poll(async () => {
          await jobs.deploy(tenantId, peer);
          return (await jobFor(peer)).status;
        })
        .toBe("waiting");
      fake.control.synchronous = false;
      await jobs.deploy(tenantId, envId);
      expect(fake.writes).toEqual([sideId, closingId]);
      const next = await edit(owner, "api-local", "API local", "create", {
        source: ["api"],
        destination: ["vnet"],
        service: ["rdp"],
        action: "allow",
      });
      expect((await post(app, owner, next)).statusCode).toBe(201);
      await jobs.deploy(tenantId, peer);
      expect(await jobFor(peer)).toMatchObject({
        version: 2,
        status: "waiting",
        write_order_recorded: false,
        replan_hold: { id: "nsg:" + closingId, version: 1 },
      });
      const side = fake.resources.get(sideId);
      assert.isDefined(side?.tags);
      delete side.tags["nsgfw-zone"];
      const baseline = (
        await db
          .selectFrom("deployed_state")
          .select("arm_state")
          .where("resource_id", "=", sideId)
          .executeTakeFirstOrThrow()
      ).arm_state;
      if (!baseline) throw Error("Missing confirmed side NSG");
      const differences = armDifferences(side, baseline);
      const stamp = new Date().toISOString();
      await sql`insert into drift_check(environment_id,attempted_at,unavailable) values(${peer},${stamp},false)`.execute(
        db,
      );
      await sql`insert into resource_drift(environment_id,kind,resource_id,baseline,differences,detected_at,checked_at,source)
        values(${peer},'nsg',${sideId},${JSON.stringify(baseline)}::jsonb,${JSON.stringify(differences)}::jsonb,${stamp},${stamp},'reconcile')`.execute(
        db,
      );
      const response = await runtime.inject({
        method: "POST",
        url: "/api/deployments/drift/overwrite",
        cookies: owner,
        headers: { origin },
        payload: {
          environmentId: peer,
          resourceId: sideId,
          checkedAt: stamp,
        },
      });
      expect(response.statusCode, response.body).toBe(202);
      fake.control.synchronous = true;
      if (retry) delete side.etag;
      const overwrite = () =>
        sql<{
          id: string;
          status: string;
          error: string | null;
        }>`select id,status,error from arm_resource_write
        where environment_id=${peer} and version=2 and id like 'overwrite/%'`.execute(
          worker,
        );
      await expect
        .poll(async () => {
          await jobs.deploy(tenantId, peer);
          return (await overwrite()).rows.map((w) => w.status);
        })
        .toEqual([retry ? "failed" : "confirmed"]);
      expect(await jobFor(peer)).toMatchObject({
        status: "waiting",
        write_order_recorded: false,
      });
      const [original] = (await overwrite()).rows;
      assert.isDefined(original);
      const queued = () =>
        sql<{
          write_ids: string[];
        }>`select write_ids from arm_deployment_retry where environment_id=${peer} and version=2`.execute(
          worker,
        );
      if (retry) {
        expect(original.error).toBe("Missing or invalid ARM resource ETag.");
        side.etag = '"repaired"';
        const accepted = await runtime.inject({
          method: "POST",
          url: `/api/deployments/${peer}/2/retry`,
          headers: { origin },
          cookies: owner,
        });
        expect(accepted.statusCode, accepted.body).toBe(202);
        await jobs.deploy(tenantId, peer);
        expect((await queued()).rows).toEqual([{ write_ids: [original.id] }]);
        expect(fake.writes).toEqual([sideId, closingId]);
        if (outcome === "changed evidence")
          delete side.tags["nsgfw-managed-by"];
      } else {
        expect(fake.writes).toEqual([sideId, closingId, sideId]);
      }
      fake.control.completed = true;
      await expect
        .poll(
          async () => {
            await jobs.deploy(tenantId, envId);
            return (await jobFor(envId)).status;
          },
          { timeout: 7000 },
        )
        .toBe("deployed");
      // Resume first materializes the opener, which inherits the pinned deadline.
      await jobs.deploy(tenantId, peer);
      if (retry) {
        expect((await queued()).rows).toEqual([]);
        if (outcome === "changed evidence") {
          expect((await overwrite()).rows).toMatchObject([
            { id: original.id, status: "failed", error: "Drift: " + sideId },
          ]);
          expect(fake.writes).toEqual([sideId, closingId]);
          return;
        }
        expect((await overwrite()).rows[0]?.status).not.toBe("failed");
      }
      expect(await jobFor(peer)).toMatchObject({
        status: "running",
        write_order_recorded: true,
      });
      const [barrier] = await armWriteWaits(worker, tenantId, peer, 2, [
        "nsg:" + openingId,
      ]);
      assert.instanceOf(barrier?.readyAt, Date);
      expect(fake.writes).not.toContain(openingId);
      await expect
        .poll(
          async () => {
            await jobs.deploy(tenantId, peer);
            return (await jobFor(peer)).status;
          },
          { timeout: 7000 },
        )
        .toBe("deployed");
      expect(await jobFor(peer)).toMatchObject({
        version: 2,
        write_order_recorded: true,
        prechecked: true,
      });
      const view = await runtime.inject({
        url: `/api/deployments/${peer}/2`,
        cookies: owner,
      });
      expect(view.statusCode, view.body).toBe(200);
      expect(view.json<DeploymentDetail>().writes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            resourceId: openingId,
            status: "confirmed",
          }),
          expect.objectContaining({
            resourceId: sideId,
            status: "confirmed",
          }),
        ]),
      );
      expect(fake.writes).toEqual([sideId, closingId, sideId, openingId]);
      const receipt = await sql<{
        started: Date;
      }>`select retry_started_at as started from arm_resource_write
        where environment_id=${peer} and version=2 and id=${"nsg:" + openingId}`.execute(
        worker,
      );
      expect(receipt.rows[0]?.started.getTime()).toBeGreaterThanOrEqual(
        barrier.readyAt.getTime(),
      );
      expect((await overwrite()).rows).toMatchObject([
        { id: original.id, status: "confirmed" },
      ]);
      await expectPublishedNsg(worker, fake.resources, sideId, 1);
      await expectPublishedNsg(worker, fake.resources, openingId, 2);
    } finally {
      await runtime.close();
    }
  });
}

it(
  "materializes the V2 opener after an independent Overwrite completes during the initial peer wait",
  () => verifyParkedOverwrite("success"),
  30000,
);

it(
  "honors the accepted Overwrite retry when a parked V2 resumes its initial plan",
  () => verifyParkedOverwrite("retry"),
  30000,
);

it(
  "rejects changed Overwrite evidence at dispatch after a parked V2 retry",
  () => verifyParkedOverwrite("changed evidence"),
  30000,
);

it("runs independent local work and fences replanning while a paired older PUT is in flight", async () => {
  const peer = randomUUID();
  const {
    owner,
    request,
    makeWorker,
    fake,
    closingId,
    openingId,
    sideId,
    restoreBaseline,
  } = await crossingDeployment(false, peer, true);
  expect((await post(app, owner, request)).statusCode).toBe(201);
  await restoreBaseline();
  const worker = makeWorker();
  fake.control.synchronous = true;
  await worker.deploy(tenantId, peer);
  await expect
    .poll(
      async () => {
        await worker.deploy(tenantId, peer);
        return (await jobFor(peer)).status;
      },
      { timeout: 4000 },
    )
    .toBe("waiting");
  expect(fake.writes).toEqual([sideId]);
  fake.control.synchronous = false;
  await worker.deploy(tenantId, envId);
  expect(fake.writes).toEqual([sideId, closingId]);
  const next = await edit(owner, "web-local", "Web local", "create", {
    source: ["web"],
    destination: ["vnet"],
    service: ["rdp"],
    action: "allow",
  });
  expect((await post(app, owner, next)).statusCode).toBe(201);
  const detail = async () =>
    (
      await app.inject({ cookies: owner, url: `/api/deployments/${peer}/1` })
    ).json<DeploymentDetail>();
  await worker.deploy(tenantId, peer);
  expect(await detail()).toMatchObject({ status: "waiting", planVersion: 1 });
  expect((await worker.due()).map((row) => row.id)).not.toContain(peer);
  expect(fake.writes).not.toContain(openingId);
  fake.control.completed = true;
  await expect
    .poll(
      async () => {
        await worker.deploy(tenantId, envId);
        await worker.deploy(tenantId, peer);
        return (await detail()).planVersion;
      },
      { timeout: 5000 },
    )
    .toBe(2);
  expect((await detail()).version).toBe(1);
  expect(fake.writes).not.toContain(openingId);
}, 20000);

deploymentWorkerTest(
  "resumes from a resource checkpoint without a peer ARM receipt only after the observed policy matches",
  resumeFromResourceCheckpoint,
  30000,
);

async function resumeFromResourceCheckpoint() {
  const peer = randomUUID();
  const {
    owner,
    request,
    makeWorker,
    closingId,
    openingId,
    restoreBaseline,
    fake,
  } = await crossingDeployment(false, peer);
  await setCrossingSettle(owner, 2);
  expect((await post(app, owner, request)).statusCode).toBe(201);
  await restoreBaseline();
  const worker = makeWorker();
  const stopped = makeWorker(() =>
    Promise.resolve("Policy pre-check stopped."),
  );
  await stopped.deploy(tenantId, envId);
  expect(await jobFor(envId)).toMatchObject({
    status: "failed",
    prechecked: false,
  });
  expect(fake.writes).toEqual([]);
  await worker.deploy(tenantId, peer);
  expect((await jobFor(peer)).status).toBe("waiting");
  // Exercise the shared dispatcher data contract without starting another provider.
  const checkpoint = sql`environment_id=${envId} and lower(resource_id)=${closingId.toLowerCase()}`;
  await sql`update deployed_state set confirmed_at=clock_timestamp() where ${checkpoint}`.execute(
    db,
  );
  expect((await worker.due()).map((row) => row.id)).not.toContain(peer);
  await sql`update deployed_state set value=(select n from version_translation v,
    lateral jsonb_array_elements(v.nsgs) n where v.version=1 and n->>'managedNsgId'=${closingId})
    where ${checkpoint}`.execute(db);
  expect((await worker.due()).map((row) => row.id)).not.toContain(peer);
  await sql`update deployed_state set confirmed_at=clock_timestamp() where ${checkpoint}`.execute(
    db,
  );
  // Open operations on this physical NSG keep the peer parked even under a different dispatcher ID.
  for (const status of ["inflight", "uncertain"]) {
    await sql`update arm_resource_write set id='other-dispatch-id',status=${status}
      where environment_id=${envId} and version=1 and resource_id=${closingId}`.execute(
      db,
    );
    expect((await worker.due()).map((row) => row.id)).not.toContain(peer);
  }
  const later = await edit(
    owner,
    "disabled-local",
    "Disabled local rule",
    "create",
    { source: ["web"], enabled: false },
  );
  expect((await post(app, owner, later)).statusCode).toBe(201);
  await worker.deploy(tenantId, peer);
  expect(
    await armWriteWaits(db, tenantId, peer, 1, ["nsg:" + openingId]),
  ).toEqual(
    expect.arrayContaining([expect.objectContaining({ readyAt: null })]),
  );
  await sql`update arm_resource_write set status='superseded' where environment_id=${envId} and version=1 and id='other-dispatch-id'`.execute(
    db,
  );
  await sql`insert into recovery_handover(environment_id,previous_instance,previous_instances,new_instance,copied_through)
    values(${envId},gen_random_uuid(),'{}',gen_random_uuid(),1)`.execute(db);
  expect((await worker.due()).map((row) => row.id)).not.toContain(peer);
  await sql`update recovery_handover set confirmed_at=clock_timestamp() where environment_id=${envId}`.execute(
    db,
  );
  expect((await worker.due()).map((row) => row.id)).toContain(peer);
  await worker.deploy(tenantId, peer);
  expect((await jobFor(peer)).status).toBe("running");
  expect(fake.writes).not.toContain(openingId);
  const opener = "nsg:" + openingId;
  const barriers = () => armWriteWaits(db, tenantId, peer, 1, [opener]);
  const [settling] = await barriers();
  expect(settling?.seconds).toBe(2);
  assert.instanceOf(settling?.readyAt, Date);
  // Settle needs only the database clock. Run the worker when the opener is eligible.
  await expect
    .poll(barriers, {
      timeout: 5000,
      interval: 150,
    })
    .toEqual([]);
  await worker.deploy(tenantId, peer);
  expect(fake.writes).toEqual([openingId]);
  fake.control.completed = true;
  await expect
    .poll(
      async () => {
        const result =
          await sql`select from arm_resource_write where environment_id=${peer} and version=1 and id=${opener}
          and status='inflight' and due_at<=clock_timestamp()`.execute(db);
        return result.rows.length;
      },
      { timeout: 4000 },
    )
    .toBe(1);
  await worker.deploy(tenantId, peer);
  expect((await jobFor(peer)).status).toBe("deployed");
  expect(fake.writes).toEqual([openingId]);
  const receipt = await deployments
    .selectFrom("arm_resource_write")
    .select(["status", "retry_started_at"])
    .where("environment_id", "=", peer)
    .where("version", "=", 1)
    .where("id", "=", opener)
    .executeTakeFirstOrThrow();
  expect(receipt.status).toBe("confirmed");
  expect(receipt.retry_started_at.getTime()).toBeGreaterThanOrEqual(
    settling.readyAt.getTime(),
  );
}

deploymentWorkerTest(
  "durably checkpoints Succeeded, takes a full Settle time on restart and releases the opening write once",
  checkSettleAfterRestart,
  30000,
);

async function checkSettleAfterRestart() {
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
}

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

it("carries a confirmed Crossing predecessor into a superseding Version and protects a legacy wait after restart", async () => {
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
  const response = await app.inject({
    url: `/api/deployments/${envId}/2`,
    cookies: owner,
  });
  expect(response.statusCode).toBe(200);
  const opening = response
    .json<DeploymentDetail>()
    .writes.find((w) => w.resourceId === openingId);
  expect(opening?.dependencies).toMatchObject([
    {
      version: 1,
      id: "nsg:" + closingId,
      resourceId: closingId,
      status: "confirmed",
    },
  ]);
  expect(opening?.waits).toMatchObject([
    {
      version: 1,
      resourceId: closingId,
      seconds: 10,
      kind: "settle",
      crossings: [{ destinationPort: 22 }],
    },
  ]);
  expect(Date.parse(opening?.waits?.[0]?.readyAt ?? "")).toBe(
    firstWait.readyAt.getTime(),
  );

  // Match the defaults read back by the schema-019 upgrade test. The old
  // planner stored an inherited deadline in due_at without a dependency edge.
  const { confirmed_at: oldConfirmation } = await closing();
  if (!oldConfirmation) throw new Error("Missing legacy confirmation.");
  const legacyDue = new Date(oldConfirmation.getTime() + 10000);
  await deployments
    .updateTable("arm_deployment")
    .set({
      settle_from: null,
      settle_sweep_active: false,
      write_order_recorded: false,
      write_order_cycle: null,
      prechecked: false,
      precheck_due_at: null,
    })
    .where("environment_id", "=", envId)
    .where("version", "in", [1, 2])
    .execute();
  await deployments
    .updateTable("arm_resource_write")
    .set({
      succeeded_at: null,
      legacy_settle: null,
      region: null,
      precheck_denied: false,
    })
    .where("environment_id", "=", envId)
    .where("version", "in", [1, 2])
    .execute();
  await deployments
    .updateTable("arm_resource_write")
    .set({ dependencies: "[]", due_at: legacyDue })
    .where("environment_id", "=", envId)
    .where("id", "=", "nsg:" + openingId)
    .where("version", "=", 2)
    .execute();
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

async function setCrossingSettle(
  owner: Cookies,
  seconds: number,
  privateEndpointSettleSeconds?: number,
) {
  const changed = await app.inject({
    url: "/api/instance/settings",
    method: "PATCH",
    cookies: owner,
    headers: { origin },
    payload: { settleSeconds: seconds, privateEndpointSettleSeconds },
  });
  expect(changed.statusCode).toBe(204);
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
  await setCrossingSettle(owner, 2);
  expect((await post(app, owner, request)).statusCode).toBe(201);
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

it.each(["PUT", "GET"] as const)(
  "fences a late %s checkpoint if the worker loses its lease",
  async (method) => {
    const { owner, request, makeWorker, fake, closingId, openingId, closing } =
      await crossingDeployment();
    expect((await post(app, owner, request)).statusCode).toBe(201);
    fake.control.synchronous = true;
    const first = makeWorker();
    if (method === "GET") await first.deploy(tenantId, envId);
    const events = new EventEmitter();
    const entered = once(events, "arrived"),
      resume = once(events, "resume");
    const send = fake.transport.sendRequest.bind(fake.transport);
    fake.transport.sendRequest = async (req) => {
      const result = await send(req);
      if (req.method === method && new URL(req.url).pathname === closingId) {
        events.emit("arrived");
        await resume;
      }
      return result;
    };
    const running = first.deploy(tenantId, envId);
    try {
      await entered;
      await sql`update arm_environment_lease set expires_at=clock_timestamp()-interval '1 second'
      where environment_id=${envId}`.execute(db);
    } finally {
      events.emit("resume");
    }
    await running;
    const stale = await closing();
    expect(stale.status).toBe("inflight");
    expect(stale.confirmed_at).toBeNull();
    if (method === "PUT") expect(stale.succeeded_at).toBeNull();
    else expect(stale.succeeded_at).toBeInstanceOf(Date);
    expect(fake.writes).toEqual([closingId]);
    await makeWorker().deploy(tenantId, envId);
    const recovered = await closing();
    expect(recovered.status).toBe("confirmed");
    expect(recovered.succeeded_at).toBeInstanceOf(Date);
    if (stale.succeeded_at)
      expect(recovered.succeeded_at).toEqual(stale.succeeded_at);
    expect(fake.writes).not.toContain(openingId);
  },
  15000,
);

it("rechecks Settle before resending an interrupted inflight opener", async () => {
  const { owner, request, makeWorker, fake, closingId, openingId, waiting } =
    await crossingDeployment();
  await setCrossingSettle(owner, 2);
  expect((await post(app, owner, request)).statusCode).toBe(201);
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
  expect(fake.writes).toEqual([closingId]);
  // A failed process retains its lease until the deadline.
  await sql`update arm_environment_lease set expires_at=clock_timestamp()-interval '1 second'
    where environment_id=${envId} and owner is not null`.execute(db);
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
  await setCrossingSettle(owner, 10);
  expect((await post(app, owner, request)).statusCode).toBe(201);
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
  const second = await edit(owner, "disabled", "Disabled proposal", "create", {
    enabled: false,
    source: ["web"],
  });
  await setCrossingSettle(owner, 1);
  const replacement = makeWorker();
  await replacement.deploy(tenantId, envId);
  const due = (await waiting())[0]?.readyAt;
  assert.instanceOf(due, Date);
  expect((await post(app, owner, second)).statusCode).toBe(201);
  await replacement.deploy(tenantId, envId);
  expect(
    await armWriteWaits(db, tenantId, envId, 2, ["nsg:" + openingId]),
  ).toMatchObject([
    {
      dependencyVersion: 1,
      dependencyId: "nsg:" + closingId,
      seconds: 10,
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
      { timeout: 18000, interval: 100 },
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
}, 35000);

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
  const viewer = await deploymentViewer(owner, envId);
  for (const url of [
    "/api/deployments/" + envId + "/1",
    "/api/deployments",
    "/api/deployments/overview",
  ]) {
    const response = await app.inject({ url, cookies: viewer });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain("Not orderable.");
    expect(response.body).not.toContain(openingId);
    expect(response.body).not.toContain("destinationPort");
    expect(response.body).not.toContain(peer);
  }
  expect(
    (
      await app.inject({
        url: "/api/deployments/" + peer + "/1",
        cookies: viewer,
      })
    ).statusCode,
  ).toBe(404);
  expect(fake.writes).toEqual([]);
}, 20000);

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
    // The pre-check reads run in parallel; the first request is throttled and
    // its retry follows the other reads after Retry-After.
    const [first] = reads;
    const retry = reads.slice(1).find((read) => read.id === first?.id);
    if (!first || !retry) throw new Error("Missing throttled read or retry.");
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

it("blocks publication and the first deployment write on independent Azure Policy evaluations", async () => {
  const owner = await armSession();
  await db.deleteFrom("rule_base_value").execute();
  await db.deleteFrom("deployed_state").execute();
  const { id, subnet, nsg, access, fake, request } = await onboard(
    owner,
    "Azure Policy",
  );
  const arm = deploymentArm(
    fakeCredential,
    sharedReadBudget(db),
    fake.transport,
  );
  const assignment =
    subnet.slice(0, subnet.toLowerCase().indexOf("/providers/")) +
    "/providers/Microsoft.Authorization/policyAssignments/guardrail";
  let deny = true;
  const names: string[] = [];
  const policy = policyGate(
    policyPrecheck((url, body) => {
      if (url.pathname.endsWith("/policyExemptions"))
        return Promise.resolve({ value: [] });
      if (url.pathname === assignment)
        return Promise.resolve({
          properties: { displayName: "Private assignment" },
        });
      expect(url.pathname).toMatch(/checkPolicyRestrictions$/);
      const { name } = (
        body as { resourceDetails: { resourceContent: { name: string } } }
      ).resourceDetails.resourceContent;
      names.push(name);
      return Promise.resolve({
        fieldRestrictions:
          name === subnet.split("/").at(-1)
            ? [
                {
                  restrictions: [
                    {
                      policy: { policyAssignmentId: assignment },
                      policyEffect: deny ? "Deny" : "Audit",
                      result: "Required",
                      reason: "Private provider evidence",
                    },
                  ],
                },
              ]
            : [],
      });
    }, arm),
  );
  await restartServer("replica", {
    commitPrecheck: commitPrecheck(db, tenantId, arm, policy),
  });
  const reject = await post(replica, owner, request);
  expect(reject.statusCode, reject.body).toBe(409);
  expect(reject.json()).toEqual({
    reason: "precheckFailed",
    detail: "Azure Policy denies a planned write.",
  });
  expect(
    await db.selectFrom("rule_base_version").select("number").execute(),
  ).toEqual([{ number: 0 }]);
  deny = false;
  const published = await post(replica, owner, request);
  expect(published.statusCode, published.body).toBe(201);
  deny = true;
  await armDeploymentJobs(db, tenantId, access, arm, policy).deploy(
    tenantId,
    id,
  );
  expect(await jobFor(id)).toMatchObject({
    status: "failed",
    error: "Azure Policy denies a planned write.",
  });
  expect(fake.writes).toEqual([]);
  const pair = [nsg.split("/").at(-1), subnet.split("/").at(-1)].sort();
  expect(names).toHaveLength(6);
  for (const index of [0, 2, 4])
    expect(names.slice(index, index + 2).sort()).toEqual(pair);
}, 30000);

it("passes identical planned NSG, subnet and deletion targets to both policy hooks", async () => {
  const owner = await armSession();
  await db.deleteFrom("rule_base_value").execute();
  await db.deleteFrom("deployed_state").execute();
  const { id, subnet, nsg, access, fake, zoneId } = await onboard(
    owner,
    "Hook",
  );
  const orphan = nsg + "-retired";
  const prior = {
    kind: "nsg",
    location: "eastus",
    tags: {},
    rules: [],
    flushConnection: false,
  };
  const value = { managedNsgId: orphan, inbound: [], outbound: [] };
  await sql`insert into deployed_state(environment_id, kind, resource_id, arm_state, value)
    values (${id},'nsg',${orphan},${JSON.stringify(prior)}::jsonb,${JSON.stringify(value)}::jsonb)`.execute(
    db,
  );
  fake.resources.set(orphan, {
    id: orphan,
    etag: '"old"',
    location: "eastus",
    tags: {},
    properties: {
      securityRules: [],
      flushConnection: false,
      provisioningState: "Succeeded",
    },
  });
  await db
    .updateTable("environment")
    .set({ flush_connection: true })
    .where("id", "=", id)
    .execute();
  const request = await edit(owner, "probe", "Policy target", "create", {
    source: [zoneId],
  });
  const arm = deploymentArm(
    fakeCredential,
    sharedReadBudget(db),
    fake.transport,
  );
  const evaluated: string[] = [];
  const policy = vi.fn<DeploymentPrecheck>(
    policyGate(
      policyPrecheck((url, body) => {
        if (url.pathname.endsWith("/policyExemptions"))
          return Promise.resolve({ value: [] });
        const { name } = (
          body as { resourceDetails: { resourceContent: { name: string } } }
        ).resourceDetails.resourceContent;
        evaluated.push(name);
        return Promise.resolve({
          fieldRestrictions: name.endsWith("-retired")
            ? [
                {
                  restrictions: [
                    {
                      policy: {
                        policyAssignmentId:
                          "/providers/Microsoft.Authorization/policyAssignments/create-only",
                      },
                      policyEffect: "Deny",
                      result: "Required",
                    },
                  ],
                },
              ]
            : [],
        });
      }, arm),
    ),
  );
  const api = await buildAppServer(undefined, {
    ...options,
    commitPrecheck: commitPrecheck(db, tenantId, arm, policy),
  });
  try {
    const published = await post(api, owner, request);
    expect(published.statusCode, published.body).toBe(201);
    await armDeploymentJobs(db, tenantId, access, arm, policy).deploy(
      tenantId,
      id,
    );
    expect(policy.mock.calls.map(([, context]) => context.stage)).toEqual([
      "commit",
      "deployment",
    ]);
    expect(evaluated.filter((name) => name.endsWith("-retired"))).toHaveLength(
      2,
    );
    const [commit, deployment] = policy.mock.calls;
    if (!commit || !deployment) throw new Error("Missing policy check.");
    const targets = (resources: Parameters<DeploymentPrecheck>[0]) =>
      Object.fromEntries(resources.map((r) => [r.resourceId, r.target]));
    expect(targets(commit[0])).toEqual(targets(deployment[0]));
    const instance = await db
      .selectFrom("nsgfw_instance")
      .select("id")
      .executeTakeFirstOrThrow();
    const translation = await db
      .selectFrom("version_translation")
      .select("nsgs")
      .where("version", "=", 1)
      .executeTakeFirstOrThrow();
    const translated = translation.nsgs.find((v) => v.zoneId === zoneId);
    if (!translated) throw new Error("Missing committed NSG.");
    expect(targets(commit[0])).toEqual({
      [nsg]: {
        kind: "nsg",
        location: "eastus",
        flushConnection: true,
        tags: {
          "nsgfw-managed-by": instance.id,
          "nsgfw-zone": zoneId,
          "nsgfw-version": "1",
        },
        rules: armSecurityRules(translated),
      },
      [subnet]: { kind: "subnet", nsgId: nsg },
      [orphan]: null,
    });
  } finally {
    await api.close();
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
  const { id, request, worker, fake, subnet, access } = await onboard(
    owner,
    "Budget",
  );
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
  const policy = vi.fn<DeploymentPrecheck>().mockResolvedValue(null);
  const takeover = armDeploymentJobs(
    db,
    tenantId,
    access,
    deploymentArm(fakeCredential, sharedReadBudget(db), fake.transport),
    policy,
  );
  await takeover.deploy(tenantId, id);
  await takeover.deploy(tenantId, id);
  expect(
    policy.mock.calls.map(([resources]) => resources.map((r) => r.resourceId)),
  ).toEqual([[subnet]]);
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
  await takeover.deploy(tenantId, id);
  expect(fake.writes).toHaveLength(2);
}, 20000);

it("rechecks an unresolved pre-022 intent before granting a replacement send", async () => {
  const owner = await armSession();
  const { id, request, worker, fake, subnet, nsg, access } = await onboard(
    owner,
    "Recovered",
  );
  expect((await post(app, owner, request)).statusCode).toBe(201);
  await worker.deploy(tenantId, id);
  expect(fake.writes).toEqual([nsg]);
  // The prior process recorded an intent before reaching the wire. Its old baseline is still live.
  fake.resources.delete(nsg);
  await sql`update arm_deployment set prechecked=false where environment_id=${id}`.execute(
    db,
  );
  await sql`update arm_resource_write set operation=null,accepted=false where environment_id=${id} and status='inflight'`.execute(
    db,
  );
  await sql`update arm_environment_lease set owner=gen_random_uuid(),expires_at=clock_timestamp() where environment_id=${id}`.execute(
    db,
  );
  const policy = vi
    .fn<DeploymentPrecheck>()
    .mockResolvedValue("Policy denied.");
  const takeover = armDeploymentJobs(
    db,
    tenantId,
    access,
    deploymentArm(fakeCredential, sharedReadBudget(db), fake.transport),
    policy,
  );
  await takeover.deploy(tenantId, id);
  await takeover.deploy(tenantId, id);
  expect(
    policy.mock.calls.map(([resources]) =>
      resources.map((r) => r.resourceId).sort(),
    ),
  ).toEqual([[nsg, subnet].sort()]);
  expect(await jobFor(id)).toMatchObject({
    status: "failed",
    error: "Policy denied.",
  });
  expect(fake.writes).toEqual([nsg]);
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
      // Publishing the peer draft rebases the open author's revision in the same transaction.
      expect(result.json()).toEqual({ reason: "staleRevision" });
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
  if (!a.observation.naming || !secondary.naming)
    throw new Error("Missing naming fixture.");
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
  const permissions = a.access.permissions.bind(a.access);
  a.access.permissions = () =>
    Promise.reject(new AzureReadDeferred("Permission check deferred.", 60_000));
  await a.worker.deploy(tenantId, a.id);
  expect((await jobFor(a.id)).status).toBe("running");
  expect(await a.worker.due()).toEqual([]);
  expect(a.fake.writes).toHaveLength(0);
  await sql`update arm_deployment set precheck_due_at=clock_timestamp() where environment_id=${a.id}`.execute(
    db,
  );
  a.access.permissions = permissions;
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

it("rechecks the NSG after an ARM operation completes during takeover", async () => {
  const owner = await armSession();
  const { id, worker, fake, nsg, request, access } = await onboard(
    owner,
    "Operation completes during takeover",
  );
  expect((await post(app, owner, request)).statusCode).toBe(201);
  fake.control.completed = false;
  await worker.deploy(tenantId, id);
  expect(fake.writes).toEqual([nsg]);
  const applied = fake.resources.get(nsg);
  if (!applied) throw new Error("Missing fixture NSG after PUT.");
  fake.resources.delete(nsg);
  const send = fake.transport.sendRequest.bind(fake.transport);
  fake.transport.sendRequest = (req) => {
    if (new URL(req.url).pathname === "/operations/fixture") {
      fake.resources.set(nsg, applied);
      fake.control.completed = true;
    }
    return send(req);
  };
  // Model a crashed lease owner rather than a worker that released the lease.
  await sql`update arm_environment_lease set owner=gen_random_uuid(),expires_at=clock_timestamp()-interval '1 minute'
    where environment_id=${id}`.execute(db);
  const readFrom = fake.history.length;
  const takeover = armDeploymentJobs(
    db,
    tenantId,
    access,
    deploymentArm(fakeCredential, sharedReadBudget(db), fake.transport),
  );
  await takeover.deploy(tenantId, id);
  expect(
    fake.history
      .slice(readFrom)
      .filter(({ id }) => id === nsg || id === "/operations/fixture"),
  ).toEqual([
    { method: "GET", id: nsg },
    { method: "GET", id: "/operations/fixture" },
    { method: "GET", id: nsg },
  ]);
  expect(
    await deployments
      .selectFrom("arm_resource_write")
      .select(["status", "attempts"])
      .where("environment_id", "=", id)
      .where("resource_id", "=", nsg)
      .executeTakeFirstOrThrow(),
  ).toEqual({ status: "confirmed", attempts: 1 });
}, 20000);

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
it.each([
  "takeover",
  "source drift",
  "association drift",
  "subnet drift",
  "inventory drift",
] as const)(
  "reviews and commits existing NSG imports and verifies adoption and swap on %s",
  async (scenario) => {
    const actor = "import-author",
      owner = await session(actor);
    await db.deleteFrom("rule_base_value").execute();
    await db.deleteFrom("deployed_state").execute();
    await db.deleteFrom("legacy_version_translation").execute();
    const observed = importFixture();
    const [solo, shared] = observed.nsgs ?? [];
    if (!solo || !shared) throw new Error("Missing snapshots");
    await db
      .insertInto("environment_member")
      .values({
        environment_id: envId,
        resource: onboardingVnetId.split("/").slice(0, 3).join("/"),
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
      cookies: owner,
      headers: { origin },
      payload: { level: "none" },
    });
    async function stage(name: string, preserveBehaviour: boolean) {
      const target = {
        environmentId: envId,
        subnetId: onboardingVnetId + "/subnets/" + name,
      };
      const proposal = (
        await app.inject({
          url:
            "/api/zones/onboarding?" + new URLSearchParams(target).toString(),
          cookies: owner,
        })
      ).json<ZoneProposal>();
      expect(proposal.existing?.disposition).toBe(name);
      expect(proposal.resourceGroup).toBe(
        name === "adopt" ? "Legacy" : "Networks",
      );
      const response = await app.inject({
        url: "/api/zones/onboarding",
        method: "POST",
        headers: { origin },
        cookies: owner,
        payload: {
          ...target,
          proposalKey: proposal.proposalKey,
          token: proposal.token,
          name,
          includeDns: false,
          egressPosture: "strict",
          preserveBehaviour,
        },
      });
      expect(response.statusCode, response.body).toBe(200);
      return response.json<RuleWorkspace>();
    }
    function request(work: RuleWorkspace) {
      const set = work.changeSet;
      if (!set) throw new Error("Missing Import draft");
      return {
        setId: set.id,
        revision: set.revision,
        token: work.token,
        description: "Import existing NSGs",
      };
    }
    async function artifact(work: RuleWorkspace, status: string) {
      const current = () =>
        app.inject({
          url:
            "/api/change-sets/" +
            request(work).setId +
            "/previews/" +
            String(request(work).revision),
          cookies: owner,
        });
      await expect
        .poll(
          async () =>
            (await current()).json<{ artifact: DraftPreview | null }>().artifact
              ?.status,
          { timeout: 10000 },
        )
        .toBe(status);
      return (await current()).json<{ artifact: DraftPreview }>().artifact;
    }
    const adopt = await stage("adopt", true);
    const draft = request(adopt);
    await expect(
      sql`insert into change_set_preview(set_id,revision,read_zone_operations,read_history_operations,result,summary)
    values (${draft.setId},${draft.revision},true,true,'{"status":"ready"}','{}') on conflict do nothing`.execute(
        db,
      ),
    ).rejects.toThrow("Preview worker skipped NSG Import");
    const first = await artifact(adopt, "ready");
    if (first.status !== "ready" || !first.imports)
      throw new Error("Missing Import Preview");
    expect(first.imports[0]?.changes).toEqual([]);
    expect(first.plan.writes.map((w) => w.kind)).toEqual(["updateNsg"]);
    expect(first.preview.associations).toEqual([]);
    expect(first.preview.nsgs).toMatchObject([
      { kind: "changed", managedNsgId: solo.id },
    ]);
    expect(adopt.rules.map((r) => r.name)).toContain("Allow-Web");
    expect(adopt.zones[0]?.managedNsgId).toBe(solo.id);
    const swap = await stage("swap", false);
    const blocked = await artifact(swap, "blocked");
    expect(blocked).toMatchObject({ reason: "importNotes" });
    expect((await post(app, owner, request(swap))).statusCode).toBe(409);
    const entry =
      "imports" in blocked &&
      blocked.imports.find((i) => i.nsgId === shared.id);
    if (!entry) throw new Error("Missing swap snapshot");
    expect(entry.changes?.length).toBeGreaterThan(0);
    expect(
      swap.zones.find((z) => z.id === entry.zoneId)?.settings.inheritedDefaults,
    ).toEqual({
      inboundFromVirtualNetwork: false,
      outboundToVirtualNetwork: false,
      outboundToInternet: false,
    });
    const index = entry.notes.findIndex((n) => n.severity === "blocking");
    const acknowledgment = await app.inject({
      url: "/api/zones/onboarding/acknowledgments",
      method: "POST",
      cookies: owner,
      headers: { origin },
      payload: { zoneId: entry.zoneId, index, token: swap.token },
    });
    expect(acknowledgment.statusCode, acknowledgment.body).toBe(200);
    const work = acknowledgment.json<RuleWorkspace>(),
      preview = await artifact(work, "ready");
    if (preview.status !== "ready" || !preview.imports)
      throw new Error("Missing reviewed Import");
    const acknowledgments = preview.imports.find(
      (i) => i.nsgId === shared.id,
    )?.acknowledgments;
    expect(acknowledgments).toMatchObject([{ index, author: actor }]);
    expect(acknowledgments?.[0]?.at).toMatch(/^\d{4}-/);
    expect(preview.plan.writes.map((w) => w.kind).sort()).toEqual([
      "associateSubnet",
      "createNsg",
      "updateNsg",
    ]);
    const { setId, revision } = request(work);
    await expect(
      sql`select verify_ready_imports(${setId}::uuid,${revision}::integer,${JSON.stringify({ ...preview, imports: [] })}::jsonb)`.execute(
        db,
      ),
    ).rejects.toThrow("Incomplete Import review");
    const [swapSubnet] = shared.subnetIds;
    if (!swapSubnet) throw new Error("Missing shared subnet");
    const fake = deploymentFixture(swapSubnet);
    fake.control.completed = true;
    fake.control.visible = true;
    for (const snapshot of [solo, shared]) {
      const id = snapshot.subnetIds[0];
      if (!id) throw new Error("Missing associated subnet");
      fake.resources.set(id, {
        id,
        etag: '"original"',
        properties: {
          addressPrefix: observed.subnets.find((s) => s.id === id)?.prefixes[0],
          privateEndpointNetworkPolicies: "Enabled",
          networkSecurityGroup: { id: snapshot.id },
          provisioningState: "Succeeded",
        },
      });
      fake.resources.set(snapshot.id, {
        id: snapshot.id,
        location: "eastus",
        etag: '"legacy"',
        tags: { owner: "network" },
        properties: {
          securityRules: snapshot.rules,
          subnets: [{ id }],
          networkInterfaces: snapshot.nicIds.map((id) => ({ id })),
          provisioningState: "Succeeded",
        },
      });
    }
    const adapter = deploymentArm(
      fakeCredential,
      sharedReadBudget(db),
      fake.transport,
    );
    await restartServer("replica", {
      commitPrecheck: commitPrecheck(db, tenantId, adapter),
    });
    const committed = await post(replica, owner, request(work));
    expect(committed.statusCode, committed.body).toBe(201);
    expect(preview.toolPaths?.results.map((result) => result.path)).toEqual(
      options.paths,
    );
    const receipt = await sql<{
      key: string;
    }>`select tool_path_review->>'reviewKey' as key from version_commit where set_id=${setId}`.execute(
      db,
    );
    expect(receipt.rows[0]?.key).toBe(preview.toolPaths?.reviewKey);
    const retained = await sql<{
      snapshot: unknown;
    }>`select snapshot from zone_import_snapshot where set_id=${request(work).setId}`.execute(
      db,
    );
    expect(retained.rows.map((r) => r.snapshot)).toEqual(
      expect.arrayContaining([solo, shared]),
    );
    const audit = (
      await app.inject({
        url: "/api/audit-log?kind=changeSets",
        cookies: owner,
      })
    ).json<{ entries: AuditEntry[] }>();
    expect(
      audit.entries.filter((e) => e.action === "acknowledgeImport"),
    ).toMatchObject([{ actorId: actor, setId: request(work).setId }]);
    const translation = await db
      .selectFrom("version_translation")
      .select(["inventory", "nsgs"])
      .where("version", "=", 1)
      .executeTakeFirstOrThrow();
    const facts = {
      scopes: [{ managedNsgId: solo.id, vnetId: onboardingVnetId }],
      vnets: translation.inventory.vnets,
    };
    for (const [source, port, verdict] of [
      ["198.51.100.4", 443, "allow"],
      ["10.26.2.4", 844, "allow"],
      ["198.51.100.4", 844, "deny"],
    ] as const) {
      const decision = evaluateFlow(
        translation.nsgs,
        {
          source: { address: source },
          destination: { address: "10.26.10.5", managedNsgId: solo.id },
          protocol: "tcp",
          port,
        },
        facts,
      );
      expect(decision.verdict).toBe(verdict);
    }
    const sharedResource = fake.resources.get(shared.id);
    const adoptedSubnet = observed.subnets.find(
      (s) => s.id === solo.subnetIds[0],
    );
    const liveSubnet = adoptedSubnet && fake.resources.get(adoptedSubnet.id);
    if (!sharedResource || !adoptedSubnet || !liveSubnet)
      throw new Error("Missing fake Import resources");
    if (scenario === "source drift")
      sharedResource.properties.securityRules = [];
    if (scenario === "subnet drift")
      liveSubnet.properties.addressPrefix = "10.99.0.0/24";
    if (scenario === "association drift")
      sharedResource.properties.networkInterfaces = [];
    if (scenario === "inventory drift") {
      adoptedSubnet.prefixes = ["10.77.0.0/24"];
      await saveNetworkRead(db, envId, 1, observed);
    }
    const lost = new Set<string>();
    const checkpoints = new Map<string, unknown>();

    const worker = armDeploymentJobs(db, tenantId, deploymentAccess(), {
      ...adapter,
      async write(id, live, target, permit, gate) {
        const receipt = await adapter.write(id, live, target, permit, gate);
        if (
          scenario === "takeover" &&
          (id === swapSubnet || id === solo.id) &&
          !lost.has(id)
        ) {
          lost.add(id);
          await sql`update arm_environment_lease set expires_at=clock_timestamp()-interval '1 second' where environment_id=${envId}`.execute(
            db,
          );
          throw new Error("Lost ACK after Azure accepted PUT");
        }
        return receipt;
      },
    });
    await expect
      .poll(
        async () => {
          await worker.deploy(tenantId, envId);
          for (const id of lost) {
            if (checkpoints.has(id)) continue;
            const original = id === solo.id ? solo : shared;
            const checkpoint = await sql`select w.status, w.confirmed_at,
                n.value->'importBaseline' as source, s.value->>'nsgId' as association
              from arm_resource_write w join deployed_state n on n.environment_id=w.environment_id
                and n.kind='nsg' and lower(n.resource_id)=lower(${original.id})
              join deployed_state s on s.environment_id=w.environment_id and s.kind='subnet'
                and lower(s.resource_id)=lower(${original.subnetIds[0]})
              where w.environment_id=${envId} and lower(w.resource_id)=lower(${id})`.execute(
              db,
            );
            checkpoints.set(id, checkpoint.rows[0]);
          }
          return (
            await sql<{
              status: string;
              error: string | null;
            }>`select status,error from arm_deployment where environment_id=${envId}`.execute(
              db,
            )
          ).rows[0];
        },
        { timeout: 18000, interval: 150 },
      )
      .toMatchObject(
        scenario === "takeover"
          ? { status: "deployed", error: null }
          : { status: "failed" },
      );
    if (scenario === "source drift" || scenario === "association drift") {
      expect(fake.reads).toContain(shared.id);
      expect(fake.writes).not.toContain(swapSubnet);
      return;
    }
    if (scenario === "subnet drift" || scenario === "inventory drift") {
      expect(fake.writes).not.toContain(solo.id);
      expect(fake.writes).not.toContain(solo.subnetIds[0]);
      return;
    }
    const attempts = await sql<{
      id: string;
      attempts: number;
      closed: boolean;
    }>`select w.resource_id as id, count(*)::int as attempts,bool_and(b.closed_at is not null) as closed
      from arm_write_budget b join arm_resource_write w on (w.version,w.id)=(b.version,b.write_id)
      where b.environment_id=${envId} group by w.resource_id`.execute(db);
    expect(attempts.rows.sort((a, b) => a.id.localeCompare(b.id))).toEqual(
      [...fake.writes]
        .sort((a, b) => a.localeCompare(b))
        .map((id) => ({ id, attempts: 1, closed: true })),
    );
    expect(lost).toEqual(new Set([swapSubnet, solo.id]));
    for (const [id, original] of [
      [solo.id, solo],
      [swapSubnet, shared],
    ] as const) {
      expect(checkpoints.get(id)).toMatchObject({
        status: "inflight",
        confirmed_at: null,
        association: original.id,
        source: {
          rules: original.rules,
          subnetIds: original.subnetIds,
          nicIds: original.nicIds,
        },
      });
    }
    expect(fake.writes.filter((id) => id === solo.id)).toHaveLength(1);
    expect(
      (
        await sql`select from deployed_state where environment_id=${envId} and lower(resource_id)=lower(${shared.id})`.execute(
          db,
        )
      ).rows,
    ).toHaveLength(0);
    expect(fake.writes.filter((id) => id === swapSubnet)).toHaveLength(1);
    expect(
      fake.writes.filter((id) => id === solo.subnetIds[0] || id === shared.id),
    ).toHaveLength(0);
    expect(fake.resources.get(solo.id)?.tags).toMatchObject({
      "nsgfw-zone": adopt.zones[0]?.id,
      owner: "network",
    });
    expect(fake.resources.get(shared.id)?.properties.securityRules).toEqual(
      shared.rules,
    );
  },
  40000,
);

it("reports the winning changed flow when an existing Rule opens traffic despite Preserve behaviour", async () => {
  const owner = await session("changed-flow");
  const observation = importFixture(),
    [legacy] = observation.nsgs ?? [];
  if (!legacy?.subnetIds[0]) throw new Error("Missing fixture NSG");
  await db
    .updateTable("environment")
    .set({
      nsg_pattern: "nsg-{subnet}",
      resource_group_pattern: "{vnetResourceGroup}",
    })
    .where("id", "=", envId)
    .execute();
  await addOnboardingMembership();
  await saveNetworkRead(db, envId, 1, observation);
  await edit(
    owner,
    "broad",
    "Allow all",
    "create",
    { action: "allow", source: [anyAddress.id], destination: [anyAddress.id] },
    false,
  );
  const { request } = await stageDeploymentZone(
    owner,
    envId,
    legacy.subnetIds[0],
    "Legacy application",
  );
  const { artifact } = (
    await app.inject({
      url:
        "/api/change-sets/" +
        request.setId +
        "/previews/" +
        String(request.revision),
      cookies: owner,
    })
  ).json<{ artifact: DraftPreview }>();
  if (artifact.status !== "ready" || !artifact.imports)
    throw new Error("Missing reviewed Import");
  const [entry] = artifact.imports;
  expect(entry?.preserveBehaviour).toBe(true);
  expect(
    entry?.notes.some(
      (n) => n.code === "existingRuleOpens" && n.existingRuleId === "broad",
    ),
  ).toBe(true);
  expect(
    entry?.changes?.some(
      (c) => c.access === "allow" && c.direction === "inbound",
    ),
  ).toBe(true);
});

it("retains one shared snapshot while two subnets choose independent Import settings", async () => {
  const admin = await session("bootstrap"),
    principalId = randomUUID(),
    owner = await session(principalId, false),
    observation = importFixture();
  // Keep an unrelated Editor grant while adding and revoking access to the source.
  expect(
    (
      await app.inject({
        method: "PUT",
        url: "/api/access/assignments",
        headers: { origin },
        cookies: admin,
        payload: {
          scope: "zone:" + zone.id,
          principalId,
          kind: "user",
          role: "editor",
        },
      })
    ).statusCode,
  ).toBe(204);
  const [shared] =
    observation.nsgs?.filter((n) => n.name === "Legacy-swap") ?? [];
  const peer = observation.subnets.find((s) => s.name === "green");
  if (!shared || !peer) throw new Error("Missing shared NSG");
  const asg = shared.id.replace(
    /networkSecurityGroups\/[^/]+$/,
    "applicationSecurityGroups/web-clients",
  );
  const clientIp = "203.0.113.7";
  const asgRule = shared.rules[1];
  if (!asgRule) throw new Error("Missing second legacy rule");
  delete asgRule.properties.sourceAddressPrefix;
  asgRule.properties.sourceApplicationSecurityGroups = [{ id: asg }];
  asgRule.properties.sourcePortRange = "*";
  shared.asgMembers = { [asg.toLowerCase()]: [clientIp] };
  peer.nsgId = shared.id;
  shared.nicIds = [];
  shared.subnetIds.push(peer.id);
  await db
    .updateTable("environment")
    .set({
      nsg_pattern: "nsg-{subnet}",
      resource_group_pattern: "{vnetResourceGroup}",
    })
    .where("id", "=", envId)
    .execute();
  await addOnboardingMembership();
  await saveNetworkRead(db, envId, 1, observation);
  const previewAccess = async (method: "PUT" | "DELETE") => {
    expect(
      (
        await app.inject({
          method,
          url: "/api/access/assignments",
          headers: { origin },
          cookies: admin,
          payload: {
            scope: "vnet:" + onboardingVnetId.toLowerCase(),
            principalId,
            kind: "user",
            ...(method === "PUT" && { role: "editor" }),
          },
        })
      ).statusCode,
    ).toBe(204);
  };
  const forbidden = await app.inject({
    url:
      "/api/zones/onboarding?" +
      new URLSearchParams({
        environmentId: envId,
        subnetId: peer.id,
      }).toString(),
    cookies: owner,
  });
  expect(forbidden.statusCode).toBe(403);
  await previewAccess("PUT");
  for (const [index, subnetId] of shared.subnetIds.entries()) {
    const target = { environmentId: envId, subnetId };
    const proposal = (
      await app.inject({
        url: "/api/zones/onboarding?" + new URLSearchParams(target).toString(),
        cookies: owner,
      })
    ).json<ZoneProposal>();
    expect(proposal.existing?.disposition).toBe("swap");
    const response = await app.inject({
      url: "/api/zones/onboarding",
      method: "POST",
      headers: { origin },
      cookies: owner,
      payload: {
        ...target,
        proposalKey: proposal.proposalKey,
        token: proposal.token,
        name: proposal.name,
        includeDns: false,
        egressPosture: "strict",
        importMode: index ? "empty" : "import",
        preserveBehaviour: !index,
      },
    });
    expect(response.statusCode, response.body).toBe(200);
    const staged = response.json<RuleWorkspace>();
    expect(
      staged.zones.find((z) => z.subnetId === subnetId)?.settings
        .inheritedDefaults.outboundToInternet,
    ).toBe(!index);
    expect(staged.rules.filter((r) => r.name === "Allow-Web")).toHaveLength(1);
    if (index === 0) {
      const set = staged.changeSet;
      if (!set) throw new Error("Missing staged Import");
      const read = async () =>
        (
          await app.inject({
            url:
              "/api/change-sets/" +
              set.id +
              "/previews/" +
              String(set.revision),
            cookies: owner,
          })
        ).json<{ artifact: DraftPreview | null }>().artifact;
      await expect
        .poll(async () => (await read())?.status, { timeout: 10000 })
        .toBe("blocked");
      const artifact = await read();
      const entry = artifact && "imports" in artifact && artifact.imports[0];
      if (!entry) throw new Error("Missing Import Preview");
      expect(
        entry.changes?.some(
          (c) =>
            c.access === "deny" &&
            c.witness.source === clientIp &&
            c.witness.destinationPort === 8443,
        ),
      ).toBe(true);
      await previewAccess("DELETE");
      const hidden = JSON.stringify(await read());
      expect(hidden).not.toContain(shared.name);
      expect(hidden).not.toContain(clientIp);
      expect(
        (
          await app.inject({
            url: "/api/zones/onboarding/acknowledgments",
            method: "POST",
            headers: { origin },
            cookies: owner,
            payload: {
              zoneId: entry.zoneId,
              index: entry.notes.findIndex((n) => n.severity === "blocking"),
              token: staged.token,
            },
          })
        ).statusCode,
      ).toBe(403);
      await previewAccess("PUT");
    }
    expect(
      (
        await sql`select from zone_import_snapshot where set_id=${staged.changeSet?.id}`.execute(
          db,
        )
      ).rows,
    ).toHaveLength(1);
  }
});

it.each(["keep", "reimport"] as const)(
  "renews import evidence and preserves independent edits for %s",
  async (choice) => {
    const actor = "refresh-author",
      owner = await session(actor);
    const observation = importFixture();
    const nsg = observation.nsgs?.[0],
      rule = nsg?.rules[0],
      subnet = nsg?.subnetIds[0];
    if (!rule || !subnet) throw new Error("Missing adoption fixture");
    await db
      .updateTable("environment")
      .set({
        nsg_pattern: "nsg-{subnet}",
        resource_group_pattern: "{vnetResourceGroup}",
      })
      .where("id", "=", envId)
      .execute();
    await addOnboardingMembership();
    await saveNetworkRead(db, envId, 1, observation);
    await edit(
      owner,
      "independent",
      "Independent Rule",
      "create",
      { enabled: false },
      false,
    );
    await edit(
      owner,
      "folder-tail",
      "Folder tail",
      "create",
      { enabled: false },
      false,
    );
    const workspace = async () =>
      (
        await app.inject({ url: "/api/rule-base", cookies: owner })
      ).json<RuleWorkspace>();
    async function folderAction(payload: object) {
      const result = await app.inject({
        url: "/api/folders/actions",
        method: "POST",
        cookies: owner,
        headers: { origin },
        payload: { ...payload, token: (await workspace()).token },
      });
      expect(result.statusCode, result.body).toBe(200);
      return result.json<RuleWorkspace>();
    }
    const initial = await folderAction({
      action: "create",
      name: "Existing manual rules",
      before: { kind: "rule", id: "independent" },
    });
    const folder = initial.folders?.[0];
    if (!folder) throw new Error("Missing Folder fixture");
    await folderAction({
      action: "place",
      ids: ["independent", "folder-tail"],
      folderId: folder.id,
    });
    const checkLayout = (work: RuleWorkspace) => {
      expect(work.folders?.map(({ id, name }) => ({ id, name }))).toEqual([
        { id: folder.id, name: folder.name },
      ]);
      expect(work.ruleFolders).toEqual({
        independent: folder.id,
        "folder-tail": folder.id,
      });
      const order = work.rules.map(({ id }) => id);
      expect(order.indexOf("folder-tail")).toBe(
        order.indexOf("independent") + 1,
      );
      expect(work.rules.length).toBeGreaterThan(2);
    };
    const { added, request } = await stageDeploymentZone(
      owner,
      envId,
      subnet,
      "Imported",
    );
    const summary = () =>
      app.inject({ url: "/api/change-sets/current/preview", cookies: owner });
    checkLayout(await workspace());
    const change = async (name: string) => {
      rule.name = name;
      await saveNetworkRead(db, envId, 1, observation);
      await summary();
    };
    await change("Revised source");
    await readyPreview(owner);
    const refreshed = await workspace();
    checkLayout(refreshed);
    const imported = refreshed.rules.find((r) => r.name === rule.name);
    if (!imported) throw new Error("Missing refreshed Rule");
    expect(
      refreshed.rules.find((r) => r.name === "Independent Rule"),
    ).toBeDefined();
    expect((await post(app, owner, request)).statusCode).toBe(409);
    await edit(
      owner,
      imported.id,
      imported.name,
      "edit",
      { ...imported, comment: "manual field" },
      false,
    );
    await change("Second source revision");
    const pending = await workspace(),
      set = pending.changeSet;
    if (!set) throw new Error("Missing pending Change set");
    const artifact = async (revision: number) =>
      (
        await app.inject({
          url: "/api/change-sets/" + set.id + "/previews/" + String(revision),
          cookies: owner,
        })
      ).json<{ artifact: DraftPreview | null }>().artifact;
    await expect
      .poll(() => artifact(set.revision), { timeout: 10000 })
      .toMatchObject({
        reason: "importSourceChanged",
        imports: [
          {
            sourceReview: {
              action: "pending",
              edits: [{ rule: { comment: "manual field" } }],
            },
          },
        ],
      });
    const choose = async (token: string) =>
      app.inject({
        method: "POST",
        url: "/api/zones/onboarding/source-decision",
        cookies: owner,
        headers: { origin },
        payload: { token, zoneId: added.id, choice },
      });
    expect((await choose(refreshed.token)).statusCode).toBe(409);
    expect((await choose(pending.token)).statusCode).toBe(200);
    await readyPreview(owner);
    const final = await workspace();
    checkLayout(final);
    if (!final.changeSet) throw new Error("Missing reviewed Change set");
    expect(final.rules.find((r) => r.id === "independent")?.name).toBe(
      "Independent Rule",
    );
    if (choice === "keep")
      expect(final.rules.find((r) => r.id === imported.id)?.comment).toBe(
        "manual field",
      );
    else
      expect(
        final.rules.find((r) => r.name === "Second source revision")?.comment,
      ).toBe("");
    expect(await artifact(final.changeSet.revision)).toMatchObject({
      imports: [{ sourceReview: { action: choice, author: actor } }],
    });
    expect(await artifact(set.revision)).toMatchObject({
      reason: "importSourceChanged",
    });
    await app.inject({
      method: "PUT",
      url: "/api/instance/approval",
      cookies: owner,
      headers: { origin },
      payload: { level: "none" },
    });
    const committed = await post(app, owner, {
      ...request,
      revision: final.changeSet.revision,
      token: final.token,
    });
    expect(committed.statusCode, committed.body).toBe(201);
  },
  25000,
);

it.each(["automatic", "keep", "reimport"] as const)(
  "derives the Inherited defaults from the refreshed source NSG for %s",
  async (action) => {
    const owner = await session("refresh-defaults");
    const approver = await session("defaults-approver");
    const observation = importFixture();
    const nsg = observation.nsgs?.[0],
      template = nsg?.rules[0],
      subnet = nsg?.subnetIds[0];
    if (!nsg || !template || !subnet)
      throw new Error("Missing adoption fixture");
    const imported = [...nsg.rules];
    // Shadows the Azure default rule AllowVnetInBound.
    nsg.rules.push({
      ...template,
      id: nsg.id + "/securityRules/deny-all-in",
      name: "deny-all-in",
      properties: {
        priority: 4096,
        protocol: "*",
        direction: "Inbound",
        access: "Deny",
        sourceAddressPrefix: "*",
        destinationAddressPrefix: "*",
        sourcePortRange: "*",
        destinationPortRange: "*",
      },
    });
    await db
      .updateTable("environment")
      .set({
        nsg_pattern: "nsg-{subnet}",
        resource_group_pattern: "{vnetResourceGroup}",
      })
      .where("id", "=", envId)
      .execute();
    await addOnboardingMembership();
    await saveNetworkRead(db, envId, 1, observation);
    const { added, request } = await stageDeploymentZone(
      owner,
      envId,
      subnet,
      "Imported",
    );
    const decide = async (
      cookies: Cookies,
      revision: number,
      decision: "submit" | "approve",
    ) => {
      const url = "/api/change-sets/" + request.setId;
      const response = await app.inject({
        url: url + "/decision",
        method: "POST",
        headers: { origin },
        cookies,
        payload: {
          decision,
          revision,
          ...(decision === "approve" && {
            approvalKey: await approvalKey(cookies, url, revision),
          }),
        },
      });
      expect(response.statusCode, response.body).toBe(204);
    };
    const defaults = added.settings.inheritedDefaults;
    expect(defaults.inboundFromVirtualNetwork).toBe(false);
    const workspace = async () =>
      (
        await app.inject({ url: "/api/rule-base", cookies: owner })
      ).json<RuleWorkspace>();
    const review = async () => {
      const { token, changeSet, zones } = await workspace();
      if (!changeSet) throw new Error("Missing Change set");
      const { artifact } = (
        await app.inject({
          url: `/api/change-sets/${changeSet.id}/previews/${String(changeSet.revision)}`,
          cookies: owner,
        })
      ).json<{ artifact: DraftPreview | null }>();
      return {
        token,
        revision: changeSet.revision,
        flags: zones.find((z) => z.id === added.id)?.settings.inheritedDefaults,
        artifact,
      };
    };
    if (action !== "automatic") {
      const [rule] = (await workspace()).rules.filter((r) =>
        r.name.startsWith(template.name),
      );
      if (!rule) throw new Error("Missing imported Rule");
      await edit(
        owner,
        rule.id,
        rule.name,
        "edit",
        { ...rule, comment: "manual field" },
        false,
      );
    }
    if (action === "automatic") {
      await policy(owner, "approver");
      await db
        .updateTable("change_set")
        .set({ description: request.description })
        .where("id", "=", request.setId)
        .execute();
      await decide(owner, request.revision, "submit");
      await decide(approver, request.revision, "approve");
    }
    // Someone removes the custom deny in Azure before the Commit.
    nsg.rules = imported;
    await saveNetworkRead(db, envId, 1, observation);
    await app.inject({
      url: "/api/change-sets/current/preview",
      cookies: owner,
    });
    if (action !== "automatic") {
      await expect
        .poll(async () => (await review()).artifact, { timeout: 10000 })
        .toMatchObject({ reason: "importSourceChanged" });
      const pending = await review();
      expect(pending.flags).toEqual(defaults);
      const chosen = await app.inject({
        method: "POST",
        url: "/api/zones/onboarding/source-decision",
        cookies: owner,
        headers: { origin },
        payload: { token: pending.token, zoneId: added.id, choice: action },
      });
      expect(chosen.statusCode, chosen.body).toBe(200);
    }
    await readyPreview(owner);
    const { token, revision, flags, artifact } = await review();
    const inherited = action !== "keep";
    expect(flags).toEqual({
      ...defaults,
      inboundFromVirtualNetwork: inherited,
    });
    if (artifact?.status !== "ready") throw new Error("Expected ready Preview");
    expect(artifact.imports[0]?.sourceReview?.action).toBe(action);
    expect(artifact.preview.affectedZoneIds).toContain(added.id);
    expect(
      artifact.preview.nsgs
        .flatMap((n) => n.rules)
        .some(
          (change) =>
            "after" in change &&
            change.after.rule.name === "nsgfw-inherit-in-vnet",
        ),
    ).toBe(inherited);
    if (action !== "automatic") return;
    // The Approval covered the closed VNet traffic of the first Preview.
    const refreshed = { ...request, revision, token };
    await decide(owner, revision, "submit");
    const unapproved = await post(app, owner, refreshed);
    expect(unapproved.statusCode).toBe(403);
    expect(unapproved.json()).toMatchObject({ reason: "approvalRequired" });
    await decide(approver, revision, "approve");
    const committed = await post(app, owner, refreshed);
    expect(committed.statusCode, committed.body).toBe(201);
    expect(
      (await workspace()).zones.find((z) => z.id === added.id)?.settings
        .inheritedDefaults,
    ).toEqual(flags);
  },
  25000,
);

it("rechecks policy before resending a failed write after REST retry", async () => {
  const owner = await armSession();
  await db.deleteFrom("rule_base_value").execute();
  await db.deleteFrom("deployed_state").execute();
  const { id, request, access, fake } = await onboard(owner, "Retry policy");
  expect((await post(app, owner, request)).statusCode).toBe(201);
  const send = fake.transport.sendRequest.bind(fake.transport);
  let puts = 0;
  fake.transport.sendRequest = async (req) => {
    if (req.method !== "PUT") return send(req);
    puts++;
    return {
      request: req,
      status: 403,
      headers: req.headers,
      bodyAsText: JSON.stringify({
        error: {
          code: "RequestDisallowedByPolicy",
          message: "Denied by fixture",
        },
      }),
    };
  };
  let checks = 0;
  let deny = false;
  const policy = policyGate(() => {
    checks++;
    return Promise.resolve({ blocked: deny, findings: [] });
  });
  const arm = deploymentArm(
    fakeCredential,
    sharedReadBudget(db),
    fake.transport,
  );
  const worker = armDeploymentJobs(db, tenantId, access, arm, policy);
  await expect
    .poll(
      async () => {
        await worker.deploy(tenantId, id);
        return (await jobFor(id)).status;
      },
      { timeout: 7000 },
    )
    .toBe("failed");
  expect([puts, checks]).toEqual([1, 1]);
  deny = true;
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  const response = await fetch(base + "/api/deployments/" + id + "/1/retry", {
    method: "POST",
    headers: {
      origin,
      cookie: "__Host-nsgfw-session=" + owner["__Host-nsgfw-session"],
    },
  });
  expect(response.status).toBe(202);
  await worker.deploy(tenantId, id);
  expect([puts, checks]).toEqual([1, 2]);
}, 20000);

it("sends a waived write past both pre-check stages and keeps Azure's policy deny as a permanent write error", async () => {
  const owner = await armSession();
  await db.deleteFrom("rule_base_value").execute();
  await db.deleteFrom("deployed_state").execute();
  const { id, subnet, nsg, access, fake, request } = await onboard(
    owner,
    "Waived policy",
  );
  const arm = deploymentArm(
    fakeCredential,
    sharedReadBudget(db),
    fake.transport,
  );
  const assignment =
    subnet.slice(0, subnet.toLowerCase().indexOf("/providers/")) +
    "/providers/Microsoft.Authorization/policyAssignments/subnet-guard";
  const policies = policyPrecheck((url, body) => {
    if (url.pathname.endsWith("/policyExemptions"))
      return Promise.resolve({ value: [] });
    if (url.pathname === assignment)
      return Promise.resolve({ properties: { displayName: "Subnet guard" } });
    const { name } = (
      body as { resourceDetails: { resourceContent: { name: string } } }
    ).resourceDetails.resourceContent;
    return Promise.resolve({
      fieldRestrictions:
        name === subnet.split("/").at(-1)
          ? [
              {
                restrictions: [
                  {
                    policy: { policyAssignmentId: assignment },
                    policyEffect: "Deny",
                    result: "Required",
                    reason: "Subnets need an approved NSG",
                  },
                ],
              },
            ]
          : [],
    });
  }, arm);
  const gate = vi.fn<DeploymentPrecheck>(
    policyGate(policies, (context, findings) =>
      waivedPolicyKeys(db, context, findings),
    ),
  );
  await restartServer("replica", {
    checkPlannedPolicies: policies,
    commitPrecheck: commitPrecheck(db, tenantId, arm, gate),
  });
  const checked = await replica.inject({
    method: "POST",
    url:
      "/api/change-sets/" +
      request.setId +
      "/previews/" +
      String(request.revision) +
      "/policy-check",
    headers: { origin },
    cookies: owner,
  });
  expect(checked.statusCode, checked.body).toBe(200);
  const result = checked.json<{
    blocked: boolean;
    canWaive: boolean;
    findings: { key: string; resourceId: string; effect: string }[];
  }>();
  expect(result).toMatchObject({ blocked: true, canWaive: true });
  const [finding] = result.findings;
  expect(finding).toMatchObject({ resourceId: subnet, effect: "Deny" });
  if (!finding) throw new Error("Missing policy finding.");
  const refused = await post(replica, owner, request);
  expect(refused.json()).toEqual({
    reason: "precheckFailed",
    detail: "Azure Policy denies a planned write.",
  });
  const waiver = await replica.inject({
    method: "POST",
    url: "/api/change-sets/" + request.setId + "/precheck-waivers",
    headers: { origin },
    cookies: owner,
    payload: {
      revision: request.revision,
      keys: [finding.key],
      reason: "The guard misreads tool-managed NSGs",
    },
  });
  expect(waiver.statusCode, waiver.body).toBe(201);
  const published = await post(replica, owner, request);
  expect(published.statusCode, published.body).toBe(201);
  const send = fake.transport.sendRequest.bind(fake.transport);
  let deniedPuts = 0;
  fake.transport.sendRequest = async (req) => {
    if (
      req.method !== "PUT" ||
      new URL(req.url).pathname.toLowerCase() !== subnet.toLowerCase()
    )
      return send(req);
    deniedPuts++;
    return {
      request: req,
      status: 403,
      headers: req.headers,
      bodyAsText: JSON.stringify({
        error: {
          code: "RequestDisallowedByPolicy",
          message: "Resource was disallowed by policy subnet-guard",
        },
      }),
    };
  };
  const worker = armDeploymentJobs(db, tenantId, access, arm, gate);
  await expect
    .poll(
      async () => {
        await worker.deploy(tenantId, id);
        return (await jobFor(id)).status;
      },
      { timeout: 8000 },
    )
    .toBe("failed");
  expect(gate.mock.calls.map(([, context]) => context.stage)).toEqual([
    "commit",
    "commit",
    "deployment",
  ]);
  expect(fake.writes).toEqual([nsg]);
  expect(deniedPuts).toBe(1);
  const detail = (
    await app.inject({ url: "/api/deployments/" + id + "/1", cookies: owner })
  ).json<DeploymentDetail>();
  expect(detail.writes.find((w) => w.resourceId === subnet)).toMatchObject({
    status: "failed",
    attempts: 1,
    error: "ARM HTTP 403 RequestDisallowedByPolicy",
  });
}, 30000);

it("rejects stale policy results after a concurrent flush setting change", async () => {
  const owner = await armSession();
  const { id, request } = await onboard(owner, "Policy settings race");
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  const headers = {
    origin,
    cookie: "__Host-nsgfw-session=" + owner["__Host-nsgfw-session"],
  };
  let obsoletePayload = false;
  await restartServer("replica", {
    checkPlannedPolicies: async (writes) => {
      const nsg = writes.find((w) => w.target?.kind === "nsg");
      obsoletePayload =
        nsg?.target?.kind === "nsg" && !nsg.target.flushConnection;
      const settings = await fetch(
        base + "/api/environments/" + id + "/flush-connection",
        {
          method: "PUT",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ flushConnection: true }),
        },
      );
      expect(settings.status).toBe(204);
      return { blocked: false, findings: [] };
    },
  });
  const replicaUrl = await replica.listen({ host: "127.0.0.1", port: 0 });
  const result = await fetch(
    replicaUrl +
      "/api/change-sets/" +
      request.setId +
      "/previews/" +
      String(request.revision) +
      "/policy-check",
    { method: "POST", headers },
  );
  expect(obsoletePayload).toBe(true);
  expect(result.status).toBe(409);
  expect(await result.text()).toBe("");
  expect(
    await db
      .selectFrom("environment")
      .select("flush_connection")
      .where("id", "=", id)
      .executeTakeFirstOrThrow(),
  ).toEqual({ flush_connection: true });
}, 20000);

async function terraformObservationWorkerDb() {
  const api = "api_" + schema;
  const worker = "worker_" + schema;
  const roles = sql.join([sql.id(api), sql.id(worker)]);
  await sql.raw(await splitRoleGrants(api, worker)).execute(db);
  await sql`grant usage on schema ${sql.id(schema)} to ${roles}`.execute(db);
  const url = new URL(address);
  url.searchParams.set(
    "options",
    "-c search_path=" + schema + " -c role=" + worker,
  );
  const restricted = openDatabase(url.href);
  onTestFinished(async () => {
    await restricted.destroy();
    await sql`drop owned by ${roles}; drop role ${roles}`.execute(root);
  });
  const { rows } = await sql<{ readable: boolean; writable: boolean }>`
    select has_column_privilege(${api}, 'terraform_stage', 'files', 'select') as readable,
      has_table_privilege(${api}, 'terraform_stage', 'update') as writable
  `.execute(db);
  expect(rows).toEqual([{ readable: false, writable: false }]);
  return restricted;
}

it.each([false, true])(
  "observes Terraform after Git merge until timeout (successor: %s)",
  async (successor) => {
    const { git, pulls } = terraformGitFixture();
    await db
      .updateTable("environment")
      .set({
        deployment_mode: "Terraform",
        terraform_bootstrapped: true,
        terraform_bootstrap_state: JSON.stringify({
          completed: [subscriptionId],
        }),
        terraform_settings: JSON.stringify({
          owner: "test",
          name: "terraform",
          baseBranch: "main",
          pathPattern: ".",
          autoMerge: true,
          contractVersion: 1,
          applyTimeoutMinutes: 120,
        }),
      })
      .where("id", "=", envId)
      .execute();
    const checkpoint = createTranslationSnapshot(base, inventory).nsgs.find(
      (nsg) => nsg.zoneId === zone.id,
    );
    if (!checkpoint) throw new Error("Missing initial Terraform checkpoint");
    await db
      .updateTable("deployed_state")
      .set({
        arm_state: JSON.stringify({
          kind: "nsg",
          rules: armSecurityRules(checkpoint),
          location: "westeurope",
          tags: { "nsgfw-version": "0" },
          flushConnection: false,
        }),
      })
      .where("environment_id", "=", envId)
      .where("kind", "=", "nsg")
      .execute();
    const owner = await session(randomUUID());
    await allowCommit(owner);
    const draft = await edit(
      owner,
      "terraform-checkpoint",
      "Terraform checkpoint",
      "create",
    );
    const published = await post(app, owner, draft);
    expect(published.statusCode, published.body).toBe(201);
    const armWrite = vi.fn();
    const adapter = {
      get: vi.fn(),
      write: armWrite,
      nsgUsage: vi.fn(),
      handover: vi.fn(),
    } as unknown as ReturnType<typeof deploymentArm>;
    const azure = {
      permissions: vi.fn(),
      verifySubscription: vi.fn(),
      groupInventory: vi.fn(),
    };
    const arm = armDeploymentJobs(db, tenantId, azure, adapter);
    await arm.deploy(tenantId, envId);
    expect(await arm.due()).toEqual([]);
    expect(armWrite).not.toHaveBeenCalled();

    const live = async (id: string) => {
      const row = await db
        .selectFrom("deployed_state")
        .selectAll()
        .where("resource_id", "=", id)
        .executeTakeFirst();
      if (row?.arm_state?.kind === "nsg")
        return {
          id,
          location: row.arm_state.location,
          tags: row.arm_state.tags,
          properties: {
            securityRules: row.arm_state.rules,
            flushConnection: row.arm_state.flushConnection,
          },
        };
      return row && "subnetId" in row.value
        ? { id, properties: { networkSecurityGroup: { id: row.value.nsgId } } }
        : null;
    };
    const worker = terraformGithubJobs(db, tenantId, git, { get: live });
    await worker.deploy(tenantId, envId);
    await Promise.all([
      worker.deploy(tenantId, envId),
      worker.deploy(tenantId, envId),
    ]);
    await worker.deploy(tenantId, envId);
    expect(git.publish).toHaveBeenCalledTimes(1);
    expect(git.publish).toHaveBeenCalledWith(
      expect.objectContaining({ baseBranch: "main" }),
      expect.objectContaining({
        files: new Map([
          ["nsgfw.contract.json", expect.stringContaining(zone.managedNsgId)],
        ]),
      }),
    );
    expect(git.mergeWhenAllowed).toHaveBeenCalledWith(
      expect.anything(),
      1,
      "head-1",
      expect.any(Function),
    );
    const first = pulls.get(1);
    if (!first) throw new Error("Expected step pull request");
    first.state = "closed";
    await worker.deploy(tenantId, envId);
    const retry = await app.inject({
      method: "POST",
      url: "/api/deployments/" + envId + "/1/retry",
      headers: { origin },
      cookies: owner,
    });
    expect(retry.statusCode, retry.body).toBe(202);
    await worker.deploy(tenantId, envId);
    await worker.deploy(tenantId, envId);
    expect(git.publish).toHaveBeenCalledTimes(2);
    const pull = pulls.get(2);
    if (!pull) throw new Error("Expected Retry pull request");
    pull.state = "merged";
    await worker.deploy(tenantId, envId);
    await worker.deploy(tenantId, envId);
    expect(git.publish).toHaveBeenCalledTimes(2);
    const view = await app.inject({
      url: "/api/deployments/" + envId + "/1",
      cookies: owner,
    });
    expect(view.statusCode).toBe(200);
    expect(view.json()).toMatchObject({
      status: "running",
      confirmedWrites: 0,
      terraformPullRequests: [
        { number: 1, status: "closed" },
        { number: 2, status: "merged" },
      ],
    });
    if (successor) {
      const next = await edit(
        owner,
        "terraform-successor",
        "Terraform successor",
        "create",
      );
      expect((await post(app, owner, next)).statusCode).toBe(201);
      await worker.deploy(tenantId, envId);
      expect(await jobFor(envId)).toMatchObject({
        version: 2,
        status: "queued",
      });
      expect(git.publish).toHaveBeenCalledTimes(2);
    }
    if (successor)
      await db
        .updateTable("environment")
        .set({ inventory: "unreadable" })
        .where("id", "=", envId)
        .execute();
    await sql`update terraform_stage set merged_at=clock_timestamp()-interval '121 minutes'
      where environment_id=${envId} and version=1 and status='merged'`.execute(
      db,
    );
    const offlineGit = terraformGitFixture().git;
    const offlineRead = vi.fn(() =>
      Promise.reject(new Error("ARM unavailable")),
    );
    const restarted = terraformGithubJobs(
      await terraformObservationWorkerDb(),
      tenantId,
      offlineGit,
      {
        get: offlineRead,
      },
    );
    const queueSchema = schema + "_tf";
    await migrateJobQueue(address.href, queueSchema);
    const stop = await startInstanceWorker(
      address.href,
      {
        permissions: async () => {},
        deployments: restarted,
      },
      queueSchema,
    );
    try {
      await expect
        .poll(
          async () => {
            const { rows } = await sql<{
              status: string;
            }>`select status from terraform_stage
          where environment_id=${envId} and version=1 and position=1`.execute(
              db,
            );
            return rows[0]?.status;
          },
          { timeout: 6000 },
        )
        .toBe("applyTimeout");
    } finally {
      await stop();
      await root.schema.dropSchema(queueSchema).cascade().execute();
    }
    expect(offlineRead).not.toHaveBeenCalled();
    expect(offlineGit.readFile).not.toHaveBeenCalled();
    expect(offlineGit.pullRequest).not.toHaveBeenCalled();
    expect(offlineGit.publish).not.toHaveBeenCalled();
    const timedOut = await app.inject({
      url: "/api/deployments/" + envId + "/1",
      cookies: owner,
    });
    expect(timedOut.statusCode).toBe(200);
    expect(timedOut.json()).toMatchObject({
      status: "failed",
      confirmedWrites: 0,
      terraformPullRequests: [
        { number: 1, status: "closed" },
        { number: 2, status: "applyTimeout" },
      ],
      canRetry: !successor,
    });
    if (successor) {
      await restarted.deploy(tenantId, envId);
      expect(await jobFor(envId)).toMatchObject({
        version: 2,
        status: "queued",
      });
      await db
        .updateTable("environment")
        .set({ inventory: "verified" })
        .where("id", "=", envId)
        .execute();
      await worker.deploy(tenantId, envId);
      expect(await jobFor(envId)).not.toMatchObject({ status: "queued" });
    } else {
      const afterTimeout = await app.inject({
        method: "POST",
        url: "/api/deployments/" + envId + "/1/retry",
        headers: { origin },
        cookies: owner,
      });
      expect(afterTimeout.statusCode, afterTimeout.body).toBe(202);
      await worker.deploy(tenantId, envId);
      await worker.deploy(tenantId, envId);
      expect(pulls.get(3)?.state).toBe("open");
    }
    expect(armWrite).not.toHaveBeenCalled();
  },
  20000,
);

it("keeps later Terraform steps at Deployed content until the observed predecessor and Settle", async () => {
  const scenario = await crossingDeployment();
  const { owner, request, fake, closingId, openingId } = scenario;
  const { git, pulls, revisions } = terraformGitFixture();
  await db
    .updateTable("environment")
    .set({
      deployment_mode: "Terraform",
      terraform_bootstrapped: true,
      terraform_bootstrap_state: JSON.stringify({
        completed: [subscriptionId],
      }),
      terraform_settings: JSON.stringify({
        owner: "test",
        name: "terraform",
        baseBranch: "main",
        pathPattern: ".",
        autoMerge: false,
        contractVersion: 1,
        applyTimeoutMinutes: 120,
      }),
    })
    .where("id", "=", envId)
    .execute();
  for (const id of [closingId, openingId]) {
    const actual = fake.resources.get(id);
    if (!actual) throw new Error("Missing Azure fixture");
    actual.tags = { "nsgfw-version": "0" };
    await db
      .updateTable("deployed_state")
      .set({
        arm_state: JSON.stringify({
          kind: "nsg",
          location: "eastus",
          flushConnection: false,
          rules: actual.properties.securityRules,
          tags: { "nsgfw-version": "0" },
        }),
      })
      .where("resource_id", "=", id)
      .execute();
  }
  await setCrossingSettle(owner, 2);
  expect((await post(app, owner, request)).statusCode).toBe(201);
  const get = vi.fn((id: string) =>
    Promise.resolve(
      [...fake.resources].find(
        ([key]) => key.toLowerCase() === id.toLowerCase(),
      )?.[1] ?? null,
    ),
  );
  const jobs = terraformGithubJobs(db, tenantId, git, { get });
  await jobs.deploy(tenantId, envId);
  const opener = fake.resources.get(openingId);
  if (!opener) throw new Error("Missing untouched Azure NSG");
  opener.tags = { "nsgfw-version": "unexpected-drift" };
  await jobs.deploy(tenantId, envId);
  expect(pulls.size).toBe(0);
  expect(await jobFor(envId)).toMatchObject({
    status: "failed",
    error: "Drift: " + openingId,
  });
  const retry = await app.inject({
    method: "POST",
    url: "/api/deployments/" + envId + "/1/retry",
    headers: { origin },
    cookies: owner,
  });
  expect(retry.statusCode).toBe(202);
  await jobs.deploy(tenantId, envId);
  opener.tags = { "nsgfw-version": "0" };
  await jobs.deploy(tenantId, envId);
  expect(get.mock.calls.filter(([id]) => id === openingId)).toHaveLength(2);
  const first = pulls.get(1);
  if (!first) throw new Error("Missing first pull request");
  const files = (call: number) => git.publish.mock.calls[call]?.[1].files;
  const marker = (call: number, id: string) => {
    const contract = JSON.parse(
      files(call)?.get("nsgfw.contract.json") ?? "{}",
    ) as {
      nsgs: Record<string, { tags: Record<string, string> }>;
    };
    return contract.nsgs[id.toLowerCase()]?.tags["nsgfw-version"];
  };
  expect(marker(1, closingId)).toBe("1");
  expect(marker(1, openingId)).toBe("0");
  first.state = "merged";
  await jobs.deploy(tenantId, envId);
  await jobs.deploy(tenantId, envId);
  expect(pulls.size).toBe(1);

  const publishedBytes = files(1)?.get("nsgfw.contract.json");
  if (!publishedBytes) throw new Error("Missing merged contract");
  // This stage and immutable merge were produced by an older engine.
  const bytes = publishedBytes.replace(
    JSON.stringify(engineVersion),
    JSON.stringify("previous-engine"),
  );
  const olderFiles = { "nsgfw.contract.json": bytes };
  await sql`update terraform_stage set files=${JSON.stringify(olderFiles)}::jsonb
    where environment_id=${envId} and version=1 and status='merged'`.execute(
    db,
  );
  revisions.set("merge-1", new Map(Object.entries(olderFiles)));
  const contract = JSON.parse(bytes) as {
    nsgs: Record<
      string,
      {
        tags: Record<string, string>;
        securityRules: unknown[];
      }
    >;
  };
  for (const id of [closingId, openingId]) {
    const resource = fake.resources.get(id);
    const target = contract.nsgs[id.toLowerCase()];
    if (!resource || !target) throw new Error("Missing Azure target");
    resource.tags = target.tags;
    resource.properties.securityRules = target.securityRules;
  }
  const restricted = await terraformObservationWorkerDb();
  const foreignTenant = randomUUID();
  const foreign = terraformGithubJobs(restricted, foreignTenant, git, { get });
  const previousReads = git.readFile.mock.calls.length;
  expect(await foreign.due()).toEqual([]);
  await foreign.deploy(foreignTenant, envId);
  expect(git.readFile).toHaveBeenCalledTimes(previousReads);
  const restartedObserver = terraformGithubJobs(restricted, tenantId, git, {
    get,
  });
  expect(await restartedObserver.due()).toContainEqual({
    id: envId,
    tenant_id: tenantId,
  });
  await db
    .updateTable("environment")
    .set({ checked_at: new Date(0) })
    .where("id", "=", envId)
    .execute();
  await restartedObserver.deploy(tenantId, envId);
  expect(git.readFile).toHaveBeenCalledTimes(previousReads);
  await db
    .updateTable("environment")
    .set({ checked_at: new Date() })
    .where("id", "=", envId)
    .execute();
  revisions.set("merge-1", new Map([["nsgfw.contract.json", bytes + "\n"]]));
  await restartedObserver.deploy(tenantId, envId);
  const mismatched = await app.inject({
    url: "/api/deployments/" + envId + "/1",
    cookies: owner,
  });
  expect(mismatched.json()).toMatchObject({
    confirmedWrites: 0,
    terraformPullRequests: [{ status: "merged" }],
  });
  revisions.set("main", new Map([["nsgfw.contract.json", "{}"]]));
  revisions.delete("merge-1");
  const beforeMissing = get.mock.calls.length;
  await restartedObserver.deploy(tenantId, envId);
  expect(get).toHaveBeenCalledTimes(beforeMissing);

  // Even identical Git and stored bytes must describe the persisted plan.
  const wrongBytes = bytes.replaceAll(
    closingId.toLowerCase(),
    closingId.toLowerCase() + "-unexpected",
  );
  const wrongFiles = { "nsgfw.contract.json": wrongBytes };
  await sql`update terraform_stage set files=${JSON.stringify(wrongFiles)}::jsonb
    where environment_id=${envId} and version=1 and status='merged'`.execute(
    db,
  );
  revisions.set("merge-1", new Map(Object.entries(wrongFiles)));
  await restartedObserver.deploy(tenantId, envId);
  expect(get).toHaveBeenCalledTimes(beforeMissing);
  await sql`update terraform_stage set files=${JSON.stringify(olderFiles)}::jsonb
    where environment_id=${envId} and version=1 and status='merged'`.execute(
    db,
  );
  revisions.set("merge-1", new Map([["nsgfw.contract.json", bytes]]));
  const unchanged = fake.resources.get(openingId);
  if (!unchanged) throw new Error("Missing unchanged root resource");
  const openingRules = unchanged.properties.securityRules;
  delete unchanged.properties.securityRules;
  await restartedObserver.deploy(tenantId, envId);
  const partial = await app.inject({
    url: "/api/deployments/" + envId + "/1",
    cookies: owner,
  });
  expect(partial.json()).toMatchObject({
    confirmedWrites: 0,
    terraformPullRequests: [{ status: "merged" }],
  });
  unchanged.properties.securityRules = openingRules;
  await restartedObserver.deploy(tenantId, envId);
  expect(git.readFile).toHaveBeenCalledWith(
    expect.objectContaining({ baseBranch: "main" }),
    "nsgfw.contract.json",
    "merge-1",
  );
  const observed = await app.inject({
    url: "/api/deployments/" + envId + "/1",
    cookies: owner,
  });
  expect(observed.statusCode).toBe(200);
  expect(observed.json()).toMatchObject({
    confirmedWrites: 1,
    terraformPullRequests: [{ number: 1, status: "observed" }],
  });
  const checkpoint = () =>
    db
      .selectFrom("deployed_state")
      .select(["arm_state", "confirmed_at"])
      .where("environment_id", "=", envId)
      .where("resource_id", "=", closingId)
      .executeTakeFirstOrThrow();
  const confirmed = await checkpoint();
  expect(confirmed.arm_state).toMatchObject({
    tags: contract.nsgs[closingId.toLowerCase()]?.tags,
    rules: contract.nsgs[closingId.toLowerCase()]?.securityRules,
  });
  await restartedObserver.deploy(tenantId, envId);
  expect(await checkpoint()).toEqual(confirmed);
  expect(pulls.size).toBe(1);
  await sql`update arm_resource_write set confirmed_at=clock_timestamp()-interval '3 seconds',succeeded_at=clock_timestamp()-interval '3 seconds'
      where environment_id=${envId} and version=1 and lower(resource_id)=lower(${closingId})`.execute(
    db,
  );
  await jobs.deploy(tenantId, envId); // Persist the next stage intent for the queued worker.
  const terraformQueue = schema + "_tf";
  await migrateJobQueue(address.href, terraformQueue);
  const stop = await startInstanceWorker(
    address.href,
    {
      permissions: async () => {},
      deployments: restartedObserver,
    },
    terraformQueue,
  );
  try {
    await expect.poll(() => pulls.size, { timeout: 10_000 }).toBe(2);
  } finally {
    await stop();
    await root.schema.dropSchema(terraformQueue).ifExists().cascade().execute();
  }
  expect(marker(2, closingId)).toBe("1");
  expect(marker(2, openingId)).toBe("1");
  const reads = git.pullRequest.mock.calls.length;
  const requests = git.mergeWhenAllowed.mock.calls.length;
  await checkRecovery(db, {
    ...recoveryProbe,
    tenantId,
    marker: "Terraform restore test",
  });
  // Recovery mode opens and merges nothing; the worker only withdraws auto-merge.
  expect(await jobs.due()).toEqual([{ id: envId, tenant_id: tenantId }]);
  await jobs.deploy(tenantId, envId);
  expect(git.pullRequest).toHaveBeenCalledTimes(reads + 1);
  expect(git.cancelAutoMerge).toHaveBeenCalledWith(
    expect.objectContaining({ name: "terraform" }),
    2,
  );
  expect(git.mergeWhenAllowed).toHaveBeenCalledTimes(requests);
  expect(pulls.size).toBe(2);
  expect(pulls.get(2)?.state).toBe("open");
  const withdrawals = await sql<{ subject: string; result: string }>`
    select subject,result from audit_entry where action='withdrawAutoMerge'`.execute(
    db,
  );
  expect(withdrawals.rows).toEqual([
    { subject: pulls.get(2)?.url, result: "withdrawn" },
  ]);
  expect(await jobs.due()).toEqual([]);
  await jobs.deploy(tenantId, envId);
  expect(git.pullRequest).toHaveBeenCalledTimes(reads + 1);
  expect(fake.writes).toEqual([]);
}, 20_000);

it.each([false, true])(
  "batches carried openings but permits a proven closing remainder (pure closing: %s)",
  async (pureClosing) => {
    const { git, pulls } = terraformGitFixture();
    const { owner, request, fake, closingId, openingId } =
      await crossingDeployment();
    await db
      .updateTable("environment")
      .set({
        deployment_mode: "Terraform",
        terraform_bootstrapped: true,
        terraform_bootstrap_state: JSON.stringify({
          completed: [subscriptionId],
        }),
        terraform_settings: JSON.stringify({
          owner: "test",
          name: "terraform",
          baseBranch: "main",
          pathPattern: ".",
          autoMerge: false,
          contractVersion: 1,
          applyTimeoutMinutes: 120,
        }),
      })
      .where("id", "=", envId)
      .execute();
    for (const id of [closingId, openingId]) {
      const actual = fake.resources.get(id);
      if (!actual) throw new Error("Missing Azure fixture");
      actual.tags = { "nsgfw-version": "0" };
      await db
        .updateTable("deployed_state")
        .set({
          arm_state: JSON.stringify({
            kind: "nsg",
            location: "eastus",
            flushConnection: false,
            rules: actual.properties.securityRules,
            tags: actual.tags,
          }),
        })
        .where("resource_id", "=", id)
        .execute();
    }
    expect((await post(app, owner, request)).statusCode).toBe(201);
    // Reuse the normal Commit entry point and supply Tool attribution as fixture data.
    const automatic = (version: number, closeOnly = false) =>
      sql`update version_commit set actor_id='tool:fixture',terraform_close_only=${closeOnly}
      where number=${version}`.execute(db);
    await automatic(1);
    const makeWorker = () =>
      terraformGithubJobs(db, tenantId, git, {
        get: (id) => Promise.resolve(fake.resources.get(id) ?? null),
      });
    const worker = makeWorker();
    await worker.deploy(tenantId, envId);
    await worker.deploy(tenantId, envId);
    expect(pulls.get(1)?.state).toBe("open");

    const second = await edit(
      owner,
      "batch-second",
      "Second change",
      "create",
      {
        source: ["api"],
        destination: ["web"],
        action: "allow",
      },
    );
    expect((await post(app, owner, second)).statusCode).toBe(201);
    await automatic(2);
    const version = await app.inject({
      url: "/api/versions/2/export",
      cookies: owner,
    });
    expect(version.statusCode).toBe(200);
    const restarted = makeWorker();
    await restarted.deploy(tenantId, envId);
    expect(pulls.get(1)?.state).toBe("open");
    expect(pulls.size).toBe(1);
    expect(await jobFor(envId)).toMatchObject({ version: 2, status: "queued" });

    let third = await edit(
      owner,
      "batch-close",
      "Close-only change",
      "create",
      {
        source: ["web"],
        destination: ["api"],
        service: ["rdp"],
      },
    );
    if (pureClosing) {
      await edit(owner, "batch-second", "Remove staged opening", "edit", {
        enabled: false,
        source: ["api"],
        destination: ["web"],
        action: "allow",
      });
      third = await edit(owner, "ssh", "Close existing SSH", "edit", {
        enabled: false,
        source: ["vnet"],
        destination: ["api"],
        action: "allow",
        service: ["ssh"],
      });
    }
    expect((await post(app, owner, third)).statusCode).toBe(201);
    await automatic(3, true);
    await restarted.deploy(tenantId, envId);
    if (!pureClosing) {
      expect(pulls.get(1)?.state).toBe("open");
      expect(await jobFor(envId)).toMatchObject({
        version: 3,
        status: "queued",
      });
      expect(pulls.size).toBe(1);
      await sql`update terraform_stage set opened_at=clock_timestamp()-interval '31 minutes'
      where environment_id=${envId} and version=1`.execute(db);
      await restarted.deploy(tenantId, envId);
    }
    await restarted.deploy(tenantId, envId);
    if (!pureClosing) {
      const untouched = fake.resources.get(openingId);
      if (!untouched) throw new Error("Missing Azure NSG fixture");
      untouched.tags = { "nsgfw-version": "drift" };
      await restarted.deploy(tenantId, envId);
      expect(pulls.size).toBe(1);
      expect(await jobFor(envId)).toMatchObject({
        status: "failed",
        error: "Drift: " + openingId,
      });
      untouched.tags = { "nsgfw-version": "0" };
      const retry = await app.inject({
        method: "POST",
        url: "/api/deployments/" + envId + "/3/retry",
        headers: { origin },
        cookies: owner,
      });
      expect(retry.statusCode).toBe(202);
      await restarted.deploy(tenantId, envId);
    }
    await restarted.deploy(tenantId, envId);
    expect(pulls.get(1)?.state).toBe("closed");
    expect(pulls.get(2)?.state).toBe("open");
    const opened = await sql<{
      version: number;
      exempt: boolean;
    }>`select version,opened_at is null as exempt
    from terraform_stage where environment_id=${envId} and status='open'`.execute(
      db,
    );
    expect(opened.rows).toEqual([{ version: 3, exempt: pureClosing }]);
    await db
      .deleteFrom("environment_member")
      .where("environment_id", "=", envId)
      .execute();
    await restarted.deploy(tenantId, envId);
    expect(pulls.get(2)?.state).toBe("closed");
    expect(git.mergeWhenAllowed).not.toHaveBeenCalled();
    const failed = await jobFor(envId);
    expect(failed.status).toBe("failed");
    expect(failed.error).toContain("no longer verified");
  },
  20_000,
);

// Transient Azure read errors at Stage 2 or in the
// permission check must retry (architecture.md "Retry unit"), not fail the
// Deployment for good.
it("retries Stage 2 after a dropped connection on the Drift GET instead of failing the Deployment", async () => {
  const owner = await armSession(),
    a = await onboard(owner, "Stage 2 dropped GET");
  expect((await post(app, owner, a.request)).statusCode).toBe(201);
  const original = a.fake.transport.sendRequest.bind(a.fake.transport);
  let dropped = 0;
  a.fake.transport.sendRequest = async (req) => {
    if (
      req.method === "GET" &&
      new URL(req.url).pathname === a.nsg &&
      dropped === 0
    ) {
      dropped++;
      throw new Error("socket hang up");
    }
    return original(req);
  };
  await a.worker.deploy(tenantId, a.id);
  expect(dropped).toBe(1);
  await expect
    .poll(
      async () => {
        await a.worker.deploy(tenantId, a.id);
        const job = await jobFor(a.id);
        return { status: job.status, error: job.error };
      },
      { timeout: 7000 },
    )
    .toEqual({ status: "deployed", error: null });
  expect(a.fake.writes).toEqual([a.nsg, a.subnet]);
}, 20000);

it("retries a Deployment after an HTTP 500 from the permission read instead of failing its writes", async () => {
  const owner = await armSession(),
    a = await onboard(owner, "Permission 500");
  expect((await post(app, owner, a.request)).statusCode).toBe(201);
  let failures = 0;
  const access = azureEnvironmentAccess(
    tenantId,
    azureRead(fakeCredential, sharedReadBudget(db), {
      sendRequest(request) {
        if (!new URL(request.url).pathname.endsWith("/permissions"))
          throw new Error("Unexpected read.");
        const status = failures++ === 0 ? 500 : 200;
        return Promise.resolve({
          request,
          status,
          headers: request.headers,
          bodyAsText: JSON.stringify(
            status === 200
              ? { value: [{ actions: ["*"], notActions: [] }] }
              : { error: { code: "InternalServerError" } },
          ),
        });
      },
    }),
  );
  const worker = armDeploymentJobs(
    db,
    tenantId,
    access,
    deploymentArm(fakeCredential, sharedReadBudget(db), a.fake.transport),
  );
  await worker.deploy(tenantId, a.id);
  expect(failures).toBeGreaterThan(0);
  await expect
    .poll(
      async () => {
        await worker.deploy(tenantId, a.id);
        const job = await jobFor(a.id);
        return { status: job.status, error: job.error };
      },
      { timeout: 7000 },
    )
    .toEqual({ status: "deployed", error: null });
  expect(a.fake.writes).toEqual([a.nsg, a.subnet]);
}, 20000);

it("runs the permission check again after a 403 on a write and retries while the right is present", async () => {
  const owner = await armSession(),
    a = await onboard(owner, "Write 403");
  expect((await post(app, owner, a.request)).statusCode).toBe(201);
  const original = a.fake.transport.sendRequest.bind(a.fake.transport);
  let denied = 0;
  a.fake.transport.sendRequest = async (req) => {
    if (req.method === "PUT" && denied === 0) {
      denied++;
      return {
        request: req,
        status: 403,
        headers: req.headers,
        bodyAsText: JSON.stringify({
          error: {
            code: "AuthorizationFailed",
            message: "The client does not have authorization",
          },
        }),
      };
    }
    return original(req);
  };
  let checks = 0;
  const permissions = a.access.permissions.bind(a.access);
  a.access.permissions = (scope) => {
    checks++;
    return permissions(scope);
  };
  await a.worker.deploy(tenantId, a.id);
  expect(denied).toBe(1);
  const checksAtDenial = checks;
  await expect
    .poll(
      async () => {
        await a.worker.deploy(tenantId, a.id);
        const job = await jobFor(a.id);
        return { status: job.status, error: job.error };
      },
      { timeout: 7000 },
    )
    .toEqual({ status: "deployed", error: null });
  expect(checks).toBeGreaterThan(checksAtDenial);
  expect(a.fake.writes).toEqual([a.nsg, a.subnet]);
}, 20000);

it("fails a write after a 403 when the repeated permission check finds the right missing", async () => {
  const owner = await armSession(),
    a = await onboard(owner, "Write 403 missing");
  expect((await post(app, owner, a.request)).statusCode).toBe(201);
  const original = a.fake.transport.sendRequest.bind(a.fake.transport);
  let denied = 0;
  a.fake.transport.sendRequest = async (req) => {
    if (req.method === "PUT") {
      denied++;
      return {
        request: req,
        status: 403,
        headers: req.headers,
        bodyAsText: JSON.stringify({
          error: {
            code: "AuthorizationFailed",
            message: "The client does not have authorization",
          },
        }),
      };
    }
    return original(req);
  };
  const permissions = a.access.permissions.bind(a.access);
  a.access.permissions = (scope) =>
    denied
      ? Promise.resolve([
          {
            actions: ["*/read"],
            notActions: [],
            dataActions: [],
            notDataActions: [],
            conditional: false,
            flowTableCondition: false,
          },
        ])
      : permissions(scope);
  await a.worker.deploy(tenantId, a.id);
  expect(denied).toBe(1);
  const job = await jobFor(a.id);
  expect(job.status).toBe("failed");
  expect(job.error).toContain("AuthorizationFailed");
  expect(a.fake.writes).toEqual([]);
}, 20000);
