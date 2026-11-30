import { withFixturePublicationLock } from "./fixture-publication.ts";
import { writerEvidence } from "../packages/azure/dist/index.js";
import { environmentWriterEvidence } from "../apps/server/dist/terraform-writer-evidence.js";
import {
  handoverRepository,
  startHandoverRepository,
} from "./handover-repository.ts";
import { confirmHitBindings } from "./rule-hit-fixture.ts";
import { withFixtureSchemaLock } from "./fixture-schema.ts";
import { checkRecovery } from "../packages/db/dist/index.js";
import { recoveryProbe } from "../scripts/test-recovery-probe.ts";
import {
  policyGate,
  policyPrecheck,
} from "../apps/server/dist/policy-precheck.js";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildAppServer } from "../apps/server/dist/http.js";
import {
  submitPreparedExpiries,
  publishApprovedExpiries,
  publishScheduledCommits,
  changeAssignment,
  migrate,
  openDatabase,
  replaceSession,
  saveNetworkRead,
  zoneRules,
  refreshRuleHits,
  runRuleExpiry,
  waivedPolicyKeys,
} from "../packages/db/dist/index.js";
import { saveSecurityLayers } from "../packages/db/dist/security-layers.js";
import { seedCoverage, coverageGroup, homeVnet } from "./coverage-fixture.ts";
import {
  ruleBaseSchema,
  anyService,
  type Zone,
  type LayerRule,
} from "../packages/model/dist/index.js";
import { createTranslationSnapshot } from "../packages/engine/dist/index.js";
import {
  addHubWorkload,
  addWorkloads,
  importFixture,
  vnetId,
  group,
} from "./onboarding-fixture.ts";

const deploymentFixture = process.argv.includes("--deployments");
const adminSetup = process.argv.includes("--admin-setup");
const inboxFixture = process.argv.includes("--inbox");
const inboxProposals = inboxFixture && !process.argv.includes("--inbox-review");
const layerWarnings = process.argv.includes("--layer-warnings");
const scheduleFixture = process.argv.includes("--scheduled-commits");
const retranslationFixture = process.argv.includes("--retranslation");
const emergencyFixture = process.argv.includes("--emergency");
const versionFixture =
  inboxFixture ||
  retranslationFixture ||
  scheduleFixture ||
  emergencyFixture ||
  layerWarnings ||
  process.argv.includes("--versions");
const policyFixture = process.argv.includes("--policy");
const onboarding = policyFixture || process.argv.includes("--onboarding");
const flowHelpers = process.argv.includes("--flow-helpers");
const settings = process.argv.includes("--settings");
const coverage = process.argv.includes("--coverage");
const health = process.argv.includes("--health");
const versionPort = inboxFixture
  ? (process.env.INBOX_FIXTURE_PORT ?? 18108)
  : retranslationFixture
    ? (process.env.RETRANSLATION_PORT ?? 18136)
    : scheduleFixture
      ? (process.env.SCHEDULE_FIXTURE_PORT ?? 18126)
      : emergencyFixture
        ? (process.env.EMERGENCY_PORT ?? 18120)
        : (process.env.VERSIONS_PORT ?? 18084);
const appPort = policyFixture
  ? Number(process.env.POLICY_FIXTURE_PORT ?? 18106)
  : health
    ? Number(process.env.HEALTH_FIXTURE_PORT ?? 18116)
    : layerWarnings
      ? Number(process.env.LAYER_WARNINGS_PORT ?? 18104)
      : settings
        ? Number(process.env.SETTINGS_PORT ?? 18102)
        : deploymentFixture
          ? Number(process.env.DEPLOYMENT_FIXTURE_PORT ?? 18092)
          : adminSetup
            ? Number(process.env.ADMIN_SETUP_PORT ?? 18088)
            : coverage
              ? Number(process.env.COVERAGE_PORT ?? 18090)
              : onboarding
                ? Number(process.env.ONBOARDING_PORT ?? 18086)
                : versionFixture
                  ? Number(versionPort)
                  : Number(
                      process.env.NSGFW_ACCESS_TEST_PORT ??
                        process.env.IDENTITY_FIXTURE_PORT ??
                        18082,
                    );
const identityPort = appPort + 1;
const origin = "http://127.0.0.1:" + String(appPort);
const issuer = "http://127.0.0.1:" + String(identityPort);
const tenantId = randomUUID();
const identities = new Map(
  ["/admin", "/guest", "/setup", "/access-admin", "/access-viewer"].map(
    (path) =>
      [
        path,
        (inboxFixture || retranslationFixture) && path === "/guest"
          ? "00000000-0000-4000-8000-000000000079"
          : randomUUID(),
      ] as const,
  ),
);
const viewerGroup = coverage ? coverageGroup : randomUUID();
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl)
  throw new Error("DATABASE_URL is required for browser tests.");

interface Authorization {
  stepUp?: boolean;
  state: string;
  nonce: string;
  codeChallenge: string;
  redirectUri: string;
}

const requests = new Map<string, Authorization>();
const grants = new Map<
  string,
  Authorization & { isAdmin: boolean; objectId: string }
>();

// Only this test process injects a local identity provider into the real app.
const provider = createServer((req, res) => {
  const url = new URL(req.url ?? "/", issuer);
  const state = url.searchParams.get("state") ?? "";
  const request = requests.get(state);
  if (!request || req.method !== "GET") {
    res.writeHead(400).end();
    return;
  }
  if (url.pathname === "/choose") {
    const query = new URLSearchParams({ state }).toString();
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<a href="/admin?${query}">Test administrator</a>
             <a href="/editor?${query}">Test Rule editor</a>
             <a href="/access-admin?${query}">Access administrator</a>
             <a href="/access-viewer?${query}">Scoped viewer</a>
             <a href="/guest?${query}">Test guest</a>
             <a href="/setup?${query}">Environment administrator</a>`);
    return;
  }
  const objectId =
    url.pathname === "/editor" ? randomUUID() : identities.get(url.pathname);
  if (!objectId) {
    res.writeHead(404).end();
    return;
  }
  requests.delete(state);
  const code = randomUUID();
  grants.set(code, {
    ...request,
    isAdmin: !["/guest", "/access-viewer"].includes(url.pathname),
    objectId,
  });
  const callback = new URL(request.redirectUri);
  callback.search = new URLSearchParams({ code, state }).toString();
  res.writeHead(302, { Location: callback.href }).end();
});

// Publishing a Version changes the shared baseline for every editor. Give the
// publication browser flow its own Instance so other suites can run concurrently.
const runtimeUrl = process.env.NSGFW_FIXTURE_API_URL;
const isolated =
  !runtimeUrl &&
  (versionFixture ||
    onboarding ||
    adminSetup ||
    coverage ||
    deploymentFixture ||
    settings ||
    health)
    ? openDatabase(databaseUrl, "migrate")
    : undefined;
const schema =
  ((settings ||
    deploymentFixture ||
    onboarding ||
    retranslationFixture ||
    inboxFixture) &&
    process.env.NSGFW_FIXTURE_SCHEMA) ||
  "browser_versions_" + randomUUID().replaceAll("-", "");
const fixtureUrl = new URL(databaseUrl);
if (isolated) {
  await isolated.schema.createSchema(schema).execute();
  fixtureUrl.searchParams.set("options", "-c search_path=" + schema);
}
const db = openDatabase(fixtureUrl.href, "migrate");
// The migrator opens its own transaction on the scoped connection pool.
await withFixtureSchemaLock(db, "migrate", () => migrate(db));
if (versionFixture || policyFixture)
  await db
    .updateTable("instance_commit_policy")
    .set({ sharing_enabled: true })
    .execute();
// Every browser fixture runs a single current replica.
await db
  .updateTable("instance_commit_policy")
  .set({ asg_auto_adopt_enabled: true })
  .execute();
const certificateDir = health
  ? await mkdtemp(join(tmpdir(), "nsgfw-health-"))
  : undefined;
const certificatePath =
  certificateDir && join(certificateDir, "certificate.pem");
if (certificatePath) {
  const pem = execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-noenc",
      "-days",
      "10",
      "-subj",
      "/CN=HealthFixture",
      "-keyout",
      "-",
    ],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  await writeFile(certificatePath, pem, { mode: 0o600 });
}
await checkRecovery(db, recoveryProbe);
// Inventory and ARM observations for the picker, kept local to the browser fixture.
const subscription = "aaa00000-0000-4000-8000-000000000002";
const network =
  "/subscriptions/" +
  subscription +
  "/resourceGroups/net/providers/Microsoft.Network/";
const zone: Zone = {
  id: "fixture-zone",
  name: "App subnet",
  environmentId: "aaa00000-0000-4000-8000-000000000001",
  vnetId:
    deploymentFixture || health || versionFixture
      ? network + "virtualNetworks/fixture"
      : coverage || settings
        ? homeVnet
        : onboarding
          ? vnetId
          : "vnet-a",
  subnetId: flowHelpers
    ? homeVnet + "/subnets/web"
    : deploymentFixture || health || versionFixture
      ? network + "virtualNetworks/fixture/subnets/app-subnet"
      : onboarding
        ? vnetId + "/subnets/subnet-a"
        : "subnet-a",
  managedNsgId: flowHelpers
    ? network + "networkSecurityGroups/flow-helpers"
    : deploymentFixture || health || versionFixture
      ? network + "networkSecurityGroups/app-nsg"
      : onboarding
        ? group + "/providers/Microsoft.Network/networkSecurityGroups/nsg-a"
        : "nsg-a",
  prefixes: ["10.0.0.0/24"],
  settings: {
    egressPosture: "destination-enforced",
    extraPrefixes: [],
    inheritedDefaults: {
      inboundFromVirtualNetwork: true,
      outboundToVirtualNetwork: true,
      outboundToInternet: true,
    },
  },
};
if (!adminSetup) {
  await db
    .insertInto("service_tag_catalog")
    .values({
      region: "eastus",
      refreshed_at: new Date(),
      names: ["Storage.EastUS"],
      tags: JSON.stringify([
        { name: "Storage.EastUS", prefixes: ["192.0.2.0/24"] },
      ]),
    })
    .onConflict((oc) => oc.column("region").doNothing())
    .execute();

  await db
    .insertInto("environment")
    .values({
      id: zone.environmentId,
      tenant_id: tenantId,
      name: "App networks",
      scope: JSON.stringify({
        kind: "subscriptions",
        subscriptionIds: ["aaa00000-0000-4000-8000-000000000002"],
      }),
      deployment_mode: "ARM",
      nsg_pattern: "nsg-{subnet}",
      resource_group_pattern: "{vnetResourceGroup}",
      inventory: "verified",
      checked_at: new Date(),
      next_check_at: new Date(),
    })
    .onConflict((oc) => oc.column("id").doUpdateSet({ tenant_id: tenantId }))
    .execute();
  await db
    .insertInto("deployed_state")
    .values({
      environment_id: zone.environmentId,
      resource_id: zone.subnetId,
      kind: "subnet",
      value: JSON.stringify({
        subnetId: zone.subnetId,
        zoneId: zone.id,
        vnetId: zone.vnetId,
        prefixes: zone.prefixes,
        nsgId:
          onboarding || retranslationFixture || inboxFixture
            ? zone.managedNsgId
            : null,
      }),
    })
    .onConflict((oc) =>
      oc.columns(["environment_id", "kind", "resource_id"]).doNothing(),
    )
    .execute();
  // A verified Environment includes its configured subscription in the checked catalog.
  await db
    .insertInto("environment_member")
    .values({
      environment_id: zone.environmentId,
      resource: "/subscriptions/" + subscription,
    })
    .execute();
  if (health) {
    const peers = [
      { ...zone, id: "fixture-second", name: "Second subnet" },
      { ...zone, id: "fixture-hidden", name: "Hidden peer" },
    ];
    await withFixturePublicationLock(db, (transaction) =>
      transaction
        .insertInto("rule_base_value")
        .values(
          peers.map((peer) => ({
            kind: "zone",
            id: peer.id,
            first_version: 0,
            value: JSON.stringify({
              ...peer,
              subnetId: zone.vnetId + "/subnets/" + peer.id,
              managedNsgId: network + "networkSecurityGroups/" + peer.id,
            }),
          })),
        )
        .execute(),
    );
    await db
      .insertInto("permission_check")
      .values(
        (["Reader", "Writer"] as const).map((role) => ({
          environment_id: zone.environmentId,
          scope: "/subscriptions/" + subscription,
          role,
          missing: ["Microsoft.Network/networkSecurityGroups/write"],
          unverified: [],
        })),
      )
      .execute();
  }
  await withFixturePublicationLock(db, (transaction) =>
    transaction
      .insertInto("rule_base_value")
      .values({
        kind: "zone",
        id: zone.id,
        first_version: 0,
        end_version: null,
        value: JSON.stringify(zone),
      })
      .onConflict((oc) =>
        oc.columns(["kind", "id", "first_version"]).doNothing(),
      )
      .execute(),
  );
  if (health) {
    const actor = {
      id: randomUUID(),
      name: "Fixture bootstrap",
      sessionHash: randomUUID(),
    };
    await replaceSession(
      db,
      undefined,
      {
        tenant_id: tenantId,
        object_id: actor.id,
        display_name: actor.name,
        instance_admin: true,
        session_hash: actor.sessionHash,
        auth_time: new Date(),
      },
      [],
    );
    for (const id of [zone.id, "fixture-second"]) {
      const result = await changeAssignment(db, tenantId, actor, {
        scope: "zone:" + id,
        kind: "group",
        principalId: viewerGroup,
        role: "viewer",
      });
      if (result.status !== 204)
        throw new Error(
          "Failed to seed Health viewer scope: " + String(result.status),
        );
    }
  }
  if (
    (versionFixture || onboarding || deploymentFixture) &&
    !coverage &&
    !settings
  ) {
    const expiredDeny = {
      id: "expired-test-deny",
      name: "Expired deny",
      source: [zone.id],
      destination: [zone.id],
      service: [anyService.id],
      action: "deny",
      enabled: true,
      comment: "",
      ticketReference: "",
      owner: { kind: "user", id: identities.get("/admin") },
      expiryDate: "2025-01-01",
    };
    const base = ruleBaseSchema.parse({
      zones: [zone],
      addresses: [],
      services: [],
      serviceGroups: [],
      rules: inboxProposals ? [expiredDeny] : [],
    });
    const snapshot = createTranslationSnapshot(base, {
      applicationGatewayV2SubnetIds: [],
      outsideZonePrefixes: [],
      privateEndpointSubnetIds: [],
    });
    // Recorded predecessor output. The worker must discover this difference
    // from the pinned Version and build its own empty Change set.
    const historic = snapshot.nsgs.map((n) => ({
      ...n,
      inbound: n.inbound.map((r) =>
        retranslationFixture && r.name === "nsgfw-denyall-in"
          ? { ...r, name: "historical-deny-all-in" }
          : r,
      ),
    }));
    if (retranslationFixture) {
      await db
        .updateTable("instance_commit_policy")
        .set({ approval_level: "none" })
        .execute();
      await db
        .insertInto("deployed_state")
        .values(
          historic.map((n) => ({
            kind: "nsg" as const,
            resource_id: n.managedNsgId,
            environment_id: zone.environmentId,
            value: JSON.stringify(n),
          })),
        )
        .execute();
    }
    await db
      .insertInto("legacy_version_translation")
      .values({
        version: 0,
        inventory: JSON.stringify(snapshot.inventory),
        nsgs: JSON.stringify(historic),
        usage: JSON.stringify(snapshot.usage),
      })
      .execute();
    if (inboxFixture) {
      await db
        .insertInto("deployed_state")
        .values({
          kind: "nsg",
          environment_id: zone.environmentId,
          resource_id: zone.managedNsgId,
          value: JSON.stringify(snapshot.nsgs[0]),
        })
        .execute();
    }
    if (inboxProposals) {
      await withFixturePublicationLock(db, (transaction) =>
        transaction
          .insertInto("rule_base_value")
          .values({
            kind: "rule",
            id: expiredDeny.id,
            first_version: 0,
            end_version: null,
            value: JSON.stringify(expiredDeny),
          })
          .execute(),
      );
      await db
        .updateTable("instance_commit_policy")
        .set({ approval_level: "none" })
        .execute();
    }
  }

  if (layerWarnings) {
    await db
      .updateTable("instance_commit_policy")
      .set({ approval_level: "none" })
      .execute();
    const env = await db
      .selectFrom("environment")
      .select("revision")
      .where("id", "=", zone.environmentId)
      .executeTakeFirstOrThrow();
    const nic: LayerRule = {
      id: "fixture-nic-nsg/block-https",
      name: "nic-block-https",
      direction: "inbound",
      priority: 100,
      action: "Deny",
      protocol: "Tcp",
      sources: [{ kind: "prefix", value: "203.0.113.0/24" }],
      destinations: [{ kind: "prefix", value: "*" }],
      sourcePorts: ["*"],
      destinationPorts: ["443"],
      defaultRule: false,
    };
    await saveSecurityLayers(
      db,
      zone.environmentId,
      env.revision,
      new Date(),
      { avnm: [zone.vnetId.toLowerCase()], nic: [zone.subnetId.toLowerCase()] },
      {
        avnm: new Map([
          [
            zone.vnetId.toLowerCase(),
            [
              {
                ...nic,
                id: "fixture-manager/always-allow-ingress",
                name: "always-allow-ingress",
                managerId: "fixture-manager",
                groupIds: [],
                action: "AlwaysAllow",
              },
              {
                id: "fixture-manager/always-allow-egress",
                name: "always-allow-egress",
                managerId: "fixture-manager",
                groupIds: [],
                direction: "outbound",
                priority: 100,
                action: "AlwaysAllow",
                protocol: "Tcp",
                sources: [{ kind: "prefix", value: "*" }],
                destinations: [{ kind: "prefix", value: "203.0.113.0/24" }],
                sourcePorts: ["*"],
                destinationPorts: ["443"],
                defaultRule: false,
              },
            ],
          ],
        ]),
        applicability: new Map([[zone.subnetId.toLowerCase(), "applies"]]),
        nic: new Map([
          [
            zone.subnetId.toLowerCase(),
            {
              interfaceCount: 1,
              groups: [
                {
                  id: "fixture-nic-nsg",
                  interfaceIds: ["fixture-nic"],
                  rules: [
                    nic,
                    {
                      ...nic,
                      id: "fixture-nic-nsg/block-alt-https",
                      name: "nic-block-alt-https",
                      priority: 101,
                      destinationPorts: ["8443"],
                    },
                  ],
                },
              ],
            },
          ],
        ]),
      },
    );
  }

  if (coverage || settings) await seedCoverage(db, zone, flowHelpers);
  if (settings)
    await db
      .updateTable("instance_commit_policy")
      .set({ approval_level: "none" })
      .execute();
  if (onboarding) {
    const rule = {
      id: "app-local",
      name: "App subnet health check",
      source: [zone.id],
      destination: [zone.id],
      service: [anyService.id],
      action: "allow",
      enabled: true,
      comment: "",
      ticketReference: "",
      owner: { kind: "group", id: "network" },
    };
    const snapshotBase = ruleBaseSchema.parse({
      zones: [zone],
      rules: [rule],
      addresses: [],
      services: [],
      serviceGroups: [],
    });
    const initial = createTranslationSnapshot(snapshotBase, {
      applicationGatewayV2SubnetIds: [],
      outsideZonePrefixes: [],
    });
    await withFixturePublicationLock(db, (transaction) =>
      transaction
        .insertInto("rule_base_value")
        .values({
          kind: "rule",
          id: rule.id,
          value: JSON.stringify(rule),
          first_version: 0,
          end_version: null,
        })
        .execute(),
    );
    // Keep the genesis translation aligned with the seeded baseline Rule.
    await db
      .updateTable("legacy_version_translation")
      .set({
        nsgs: JSON.stringify(initial.nsgs),
        usage: JSON.stringify(initial.usage),
        placements: JSON.stringify(initial.placements),
      })
      .where("version", "=", 0)
      .execute();
    await db
      .insertInto("deployed_state")
      .values({
        environment_id: zone.environmentId,
        kind: "nsg",
        resource_id: zone.managedNsgId,
        value: JSON.stringify(initial.nsgs[0]),
      })
      .execute();
    const snapshot = importFixture();
    addHubWorkload(snapshot);
    addWorkloads(
      snapshot,
      zone.vnetId + "/subnets/blue",
      zone.vnetId + "/subnets/green",
    );
    await db
      .insertInto("permission_check")
      .values({
        environment_id: zone.environmentId,
        scope: "/subscriptions/" + subscription,
        role: "Writer",
        asg_writer: JSON.stringify({ missing: [], unverified: [] }),
        missing: [],
        unverified: [],
      })
      .execute();
    snapshot.externalAsgs = [
      {
        id: zone.managedNsgId.replace(
          /networksecuritygroups\/[^/]+$/i,
          "applicationSecurityGroups/aks",
        ),
        members: [],
        ipv6OnlyMemberIds: [
          zone.managedNsgId.replace(
            /networksecuritygroups\/[^/]+$/i,
            "networkInterfaces/ipv6-only",
          ),
        ],
      },
    ];
    for (const subnet of snapshot.subnets) {
      if (subnet.name === "blue") subnet.applicationGatewayV2 = true;
      if (subnet.name === "green") {
        subnet.privateEndpointNetworkPolicies = "Disabled";
        subnet.privateEndpointIps = ["10.26.3.4"];
        snapshot.privateEndpointSubnetIds.push(subnet.id);
      }
    }
    // The retired managed NSG is observed with its retained deny rule.
    const template = snapshot.subnets[0];
    if (!template) throw new Error("Missing subnet fixture");
    snapshot.subnets.push({
      ...template,
      id: zone.subnetId,
      nsgId: zone.managedNsgId,
      name: "subnet-a",
      prefixes: zone.prefixes,
      applicationGatewayV2: false,
    });
    const deny = snapshot.nsgs?.[0]?.rules.find(
      (rule) => rule.properties.access === "Deny",
    );
    if (!snapshot.nsgs || !deny) throw new Error("Missing observed deny rule");
    snapshot.nsgs.push({
      id: zone.managedNsgId,
      name: "nsg-a",
      subnetIds: [zone.subnetId],
      nicIds: [],
      rules: [
        {
          ...deny,
          name: "Deny-Retired",
          id: zone.managedNsgId + "/securityRules/Deny-Retired",
        },
      ],
    });
    await saveNetworkRead(db, zone.environmentId, 1, snapshot);
    await db
      .updateTable("instance_commit_policy")
      .set({ approval_level: "none" })
      .execute();
  }
}
const offlineAccess = {
  verifySubscription: () => Promise.resolve(),
  groupInventory: () => Promise.reject(new Error("No group fixture")),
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
};
let observeRecovery:
  ((subscriptions: string[]) => Record<string, unknown>[]) | undefined;
let stopDrift: (() => Promise<void>) | undefined;
let stopRecovery: (() => Promise<void>) | undefined;
if (deploymentFixture) {
  const { seedDeploymentView } =
    await import("../packages/db/test/deployment-view-fixture.ts");
  const resources = { nsg: zone.managedNsgId, subnet: zone.subnetId };
  const { second } = await seedDeploymentView(
    db,
    tenantId,
    zone.environmentId,
    zone.id,
    zone.vnetId,
    resources,
  );
  const { startBrowserRecovery } =
    await import("./deployment-retry-fixture.ts");
  stopRecovery = await startBrowserRecovery(db, tenantId, zone, offlineAccess);
  const { observeBrowserDrift } = await import("./drift-fixture.ts");
  const fixture = await observeBrowserDrift(
    db,
    tenantId,
    zone,
    second,
    process.env.NSGFW_FIXTURE_DRIFT_WORKER_URL,
  );
  stopDrift = fixture.stop;
  observeRecovery = fixture.observe;
}
if (coverage) {
  const baseline = new Date(Date.now() - 86400000);
  const resources = await db
    .selectFrom("deployed_state")
    .select("value")
    .where("environment_id", "=", zone.environmentId)
    .execute();
  await confirmHitBindings(
    db,
    tenantId,
    zone.environmentId,
    1,
    baseline,
    baseline,
    resources.map(({ value }) => value),
  );
  const access = { instance: true, grants: [], canReadZone: () => true };
  const targets = [
    { zone: "fixture-zone", rule: "local-a", count: 23 },
    { zone: "remote", rule: "prod-https", count: 999 },
  ];
  const readings = await Promise.all(
    targets.map(async (target) => {
      const detail = await zoneRules(db, tenantId, access, target.zone);
      const name = detail?.directions?.inbound.find(
        ({ origin }) => origin.kind === "rule" && origin.ruleId === target.rule,
      )?.name;
      if (!detail || !name) throw new Error("Missing fixture Rule");
      return {
        aclGroup: detail.zone.managedNsgId.toLowerCase(),
        aclRule: name,
        count: target.count,
      };
    }),
  );
  await refreshRuleHits(
    db,
    tenantId,
    "fixture-tool",
    (_targets, _days, now) => {
      const seen = new Date(now.getTime() - 22 * 60000).toISOString();
      return Promise.resolve({
        completeGroups: readings.map(({ aclGroup }) => aclGroup),
        rows: readings.map((row) => ({
          ...row,
          oldest: seen,
          newest: seen,
          intervalStart: seen,
          intervalEnd: seen,
          workspace: "fixture",
        })),
      });
    },
  );
}

const { id: recoveryOwner } = await db
  .selectFrom("nsgfw_instance")
  .select("id")
  .executeTakeFirstOrThrow();
const recoverImport =
  onboarding && process.argv.includes("--recovery-fixture")
    ? importFixture()
    : undefined;
const marked = recoverImport?.nsgs?.shift();
const tags = { "nsgfw-managed-by": recoveryOwner, "nsgfw-version": "1" };
if (recoverImport && marked) {
  marked.recoveryMarkers = tags;
  recoverImport.managedNsgs = [{ owner: recoveryOwner, snapshot: marked }];
  // A current reader always reports the workload catalog. 039c rejects a
  // complete read without it after the cataloged onboarding read above.
  recoverImport.workloadCatalogComplete = true;
  await saveNetworkRead(db, zone.environmentId, 1, recoverImport);
}
const restricted =
  marked && isolated
    ? await (
        await import("../packages/db/test/recovery-import-fixture.ts")
      ).restrictedRecoveryApi(db, fixtureUrl, schema)
    : undefined;
const runtime = restricted?.db ?? (runtimeUrl ? openDatabase(runtimeUrl) : db);
const flowReader = flowHelpers
  ? (
      await import("../packages/azure/test/traffic-fixture.ts")
    ).flowHelperTraffic(zone, true)
  : undefined;

const plannedPolicies =
  policyFixture &&
  policyPrecheck(
    (url, body) => {
      const assignmentId =
        group +
        "/providers/Microsoft.Authorization/policyAssignments/subnet-guard";
      if (url.pathname === assignmentId)
        return Promise.resolve({
          properties: { displayName: "Subnet guardrail" },
        });
      if (url.pathname.endsWith("/policyExemptions"))
        return Promise.resolve({ value: [] });
      if (!url.pathname.endsWith("/checkPolicyRestrictions"))
        throw new Error("Unexpected mock ARM path.");
      const content = (
        body as { resourceDetails: { resourceContent: { name: string } } }
      ).resourceDetails.resourceContent;
      return Promise.resolve({
        fieldRestrictions:
          content.name === "nsg-blue"
            ? [
                {
                  restrictions: [
                    {
                      policy: { policyAssignmentId: assignmentId },
                      policyEffect: "Deny",
                      result: "Required",
                      reason: "Management access requires an exception.",
                    },
                  ],
                },
              ]
            : [],
      });
    },
    { get: () => Promise.resolve({ properties: {} }) },
  );
const fixturePaths = [
  {
    source: { address: "192.0.2.4" },
    destination: { address: "198.51.100.53" },
    protocol: "udp" as const,
    port: 53,
  },
];
const fixtureActivityAt = new Date().toISOString();
const fixtureArm = (legacy: boolean) =>
  writerEvidence(
    (url) => {
      if (url.pathname.startsWith("/providers/Microsoft.ResourceGraph/")) {
        const data = legacy ? [] : [{ id: "/subscriptions/" + subscription }];
        return Promise.resolve({
          data,
          count: data.length,
          totalRecords: data.length,
          resultTruncated: "false",
        });
      }
      if (url.pathname.includes("/Microsoft.Insights/")) {
        return Promise.resolve({
          value: legacy
            ? [vnetId, zone.vnetId].map((resourceId) => ({
                resourceId,
                caller: "bicep-pipeline-1",
                eventDataId: "fixture-event-" + resourceId,
                eventTimestamp: fixtureActivityAt,
                operationName: {
                  value: "Microsoft.Network/virtualNetworks/write",
                },
                status: { value: "Succeeded" },
              }))
            : [],
        });
      }
      return Promise.resolve({ id: url.pathname });
    },
    { get: (id) => Promise.resolve({ id }) },
    [],
  );
const legacyArm = fixtureArm(true);
const emptyArm = fixtureArm(false);
const fixtureGit =
  onboarding && !policyFixture
    ? await startHandoverRepository(zone.subnetId)
    : undefined;
const app = await buildAppServer(undefined, {
  ...(onboarding && {
    readWriterEvidence: environmentWriterEvidence(
      runtime,
      tenantId,
      fixtureGit?.reader,
      (target) =>
        (target.nsgId?.toLowerCase().includes("/legacy-") ||
          (target.ownNsg &&
            target.nsgId === zone.managedNsgId.toLowerCase() &&
            target.subnetId === zone.subnetId.toLowerCase())
          ? legacyArm
          : emptyArm)(target),
    ),
  }),
  ...(plannedPolicies
    ? { checkPlannedPolicies: plannedPolicies }
    : versionFixture || onboarding
      ? {
          checkPlannedPolicies: (writes) =>
            Promise.resolve(
              emergencyFixture && writes[0]
                ? {
                    blocked: true,
                    findings: [
                      {
                        resourceId: writes[0].resourceId,
                        assignmentId: "fixture-policy",
                        displayName: "Local NSG policy",
                        effect: "deny",
                        reason: "Fixture restriction",
                        ruleName: null,
                      },
                    ],
                  }
                : { blocked: false, findings: [] },
            ),
        }
      : {}),
  recoveryResources: (subscriptions) =>
    Promise.resolve(
      observeRecovery
        ? observeRecovery(subscriptions)
        : marked
          ? [
              {
                id: marked.id,
                type: "microsoft.network/networksecuritygroups",
                tags,
                properties: {
                  securityRules: marked.rules,
                  subnets: marked.subnetIds.map((id) => ({ id })),
                  networkInterfaces: [],
                },
              },
            ]
          : [
              {
                id: network + "networkSecurityGroups/recovery-lost",
                type: "microsoft.network/networksecuritygroups",
                tags: {
                  "nsgfw-managed-by": recoveryOwner,
                  "nsgfw-version": "1",
                },
                properties: { securityRules: [], subnets: [] },
              },
            ],
    ),
  paths: fixturePaths,
  commitPrecheck: plannedPolicies
    ? policyGate(plannedPolicies, (context, findings) =>
        waivedPolicyKeys(runtime, context, findings),
      )
    : () => Promise.resolve(null),
  db: runtime,
  ...(certificatePath && { certificatePath }),
  origin,
  tenantId,
  ...(coverage && { flowIdentity: "fixture-tool" }),
  flows: {
    async read(target, direction, days) {
      if (flowReader) return flowReader.read(target, direction, days);
      if (days === 7) return { status: "noAccess" };
      const lastSeen = new Date(Date.now() - 22 * 60000).toISOString();
      const records = await db
        .selectFrom("rule_base_value")
        .select(["id", "value"])
        .where("kind", "=", "zone")
        .where("end_version", "is", null)
        .execute();
      const zoneId = records.find(
        (row) => row.value.managedNsgId === target.managedNsgId,
      )?.id;
      const rules =
        zoneId &&
        (await zoneRules(
          db,
          tenantId,
          { instance: true, grants: [], canReadZone: () => true },
          zoneId,
        ));
      const emitted =
        rules &&
        rules.directions?.[direction].find((row) => row.origin.kind === "rule")
          ?.name;
      const sample = {
        source: "203.0.113.5",
        destination: "10.0.0.22",
        sourceHere: direction === "outbound",
        destinationHere: direction === "inbound",
        protocol: "T",
        port: 443,
        count: 23,
        lastSeen,
        allowed: false,
        aclGroup: target.managedNsgId,
        aclRule:
          direction === "inbound"
            ? "DefaultRule_DenyAllInBound"
            : "DefaultRule_DenyAllOutBound",
        layer: null,
        interfaces: [],
      };
      return {
        status: "ready",
        newest: days === 30 ? null : lastSeen,
        intervals: [10],
        filtered: false,
        truncated: false,
        rows:
          days === 30
            ? []
            : [
                sample,
                ...(emitted
                  ? [
                      {
                        ...sample,
                        source: "10.0.0.19",
                        aclRule: "UserRule_" + emitted,
                      },
                    ]
                  : []),
              ],
      };
    },
  },
  azure: offlineAccess,
  git: {
    allowsAutoMerge: () => Promise.resolve(false),
    listFiles: () => Promise.resolve([]),
    readFile: () => Promise.resolve(null),
    publish: () =>
      Promise.reject(new Error("This fixture has no Terraform worker")),
    pullRequest: () =>
      Promise.reject(new Error("This fixture has no Terraform worker")),
    close: () =>
      Promise.reject(new Error("This fixture has no Terraform worker")),
    mergeWhenAllowed: () =>
      Promise.reject(new Error("This fixture has no Terraform worker")),
    changedFiles: () =>
      Promise.reject(new Error("This fixture has no Terraform worker")),
  },
  accessContact: "access@example.test",
  identityProvider: {
    directory: {
      groups: (id) =>
        Promise.resolve(
          id === identities.get("/access-viewer") ? [viewerGroup] : [],
        ),
      search: (kind, query) =>
        Promise.resolve(
          kind === "group" && "network readers".startsWith(query.toLowerCase())
            ? [{ id: viewerGroup, name: "Network readers", kind }]
            : [],
        ),
    },
    authorizationUrl(request) {
      requests.set(request.state, request);
      const url = new URL("/choose", issuer);
      url.searchParams.set("state", request.state);
      return Promise.resolve(url.href);
    },
    async redeem({ code, codeVerifier, nonce, state, redirectUri }) {
      const grant = grants.get(code);
      grants.delete(code);
      const challenge = createHash("sha256")
        .update(codeVerifier)
        .digest("base64url");
      if (
        !grant ||
        grant.state !== state ||
        grant.nonce !== nonce ||
        grant.redirectUri !== redirectUri ||
        grant.codeChallenge !== challenge
      ) {
        throw new Error("Invalid fixture grant");
      }
      return Promise.resolve({
        tenantId,
        objectId: grant.objectId,
        displayName: grant.isAdmin ? "Test administrator" : "Test guest",
        ...(grant.stepUp || grant.objectId !== identities.get("/access-admin")
          ? { authTime: Math.floor(Date.now() / 1000) }
          : {}),
        roles: grant.isAdmin ? ["InstanceAdmin"] : [],
      });
    },
  },
});

if (retranslationFixture)
  app.post("/fixture/retranslation-worker", async () => {
    await submitPreparedExpiries(
      db,
      tenantId,
      () => Promise.resolve({ blocked: false, findings: [] }),
      fixturePaths,
    );
    await publishApprovedExpiries(db, { tenantId, paths: fixturePaths }, () =>
      Promise.resolve(null),
    );
    return {};
  });

const scheduleWorker =
  scheduleFixture && process.env.NSGFW_FIXTURE_WORKER_URL
    ? openDatabase(process.env.NSGFW_FIXTURE_WORKER_URL)
    : runtime;
if (scheduleFixture)
  app.post<{ Params: { id: string } }>(
    "/fixture/scheduled-stage-one/:id",
    async (req) => {
      // Advance this fixture's deadline, then run the production worker with a
      // local Stage 1 reader. No real clock delay or external reads are needed.
      let checks = 0;
      await db
        .$extendTables<{ scheduled_commit: { set_id: string; due_at: Date } }>()
        .updateTable("scheduled_commit")
        .set({ due_at: new Date(0) })
        .where("set_id", "=", req.params.id)
        .execute();
      await publishScheduledCommits(
        scheduleWorker,
        { tenantId, paths: fixturePaths },
        (_resources, context) => {
          if (context.stage === "commit" && context.setId === req.params.id)
            checks++;
          return Promise.resolve("Fixture Stage 1 denial");
        },
      );
      return { checks };
    },
  );

if (fixtureGit) {
  app.post<{ Params: { mode: string } }>(
    "/fixture/writer-repository/:mode",
    async (request) => {
      const { mode } = request.params;
      if (mode === "terraform" || mode === "arm") {
        await db
          .updateTable("environment")
          .set({
            deployment_mode: mode === "terraform" ? "Terraform" : "ARM",
            terraform_settings:
              mode === "terraform" ? JSON.stringify(handoverRepository) : null,
            terraform_bootstrapped: mode === "terraform",
            revision: (eb) => eb("revision", "+", 1),
          })
          .where("id", "=", zone.environmentId)
          .execute();
        fixtureGit.mode("available");
      } else if (mode === "move") {
        fixtureGit.moveWriter();
      } else if (mode === "add-dynamic") {
        await fixtureGit.addDynamicWriter();
      } else if (mode === "remove-dynamic") {
        fixtureGit.removeDynamicWriter();
      } else if (mode === "template") {
        await fixtureGit.useTemplate();
      } else if (mode === "add-module" || mode === "change-module") {
        await fixtureGit.changeModule(
          mode === "add-module" ? "5.0.0" : "5.1.0",
        );
      } else if (mode === "restore-writer") {
        fixtureGit.restoreWriter();
      } else {
        fixtureGit.mode(mode);
      }
      return { reads: fixtureGit.reads(), revision: fixtureGit.revision() };
    },
  );
}

if (onboarding)
  app.post("/fixture/change-import-source", async () => {
    const { snapshot } = await db
      .selectFrom("network_observation")
      .select("snapshot")
      .where("environment_id", "=", zone.environmentId)
      .executeTakeFirstOrThrow();
    const rule = snapshot?.nsgs?.find((n) => n.name === "Legacy-adopt")
      ?.rules[0];
    if (!snapshot || !rule) throw new Error("Missing adoption source");
    rule.properties.destinationPortRange = "8443";
    await saveNetworkRead(db, zone.environmentId, 1, snapshot);
    return {};
  });

// Simulate a later complete inventory read on this isolated browser fixture.
if (onboarding)
  app.post<{ Params: { name: string } }>(
    "/fixture/drop-subnet/:name",
    async (req) => {
      const { snapshot } = await db
        .selectFrom("network_observation")
        .select("snapshot")
        .where("environment_id", "=", zone.environmentId)
        .executeTakeFirstOrThrow();
      if (!snapshot) throw new Error("Missing fixture observation");
      const removed = snapshot.subnets.find((s) => s.name === req.params.name);
      if (!removed) throw new Error("Missing fixture subnet");
      await saveNetworkRead(db, zone.environmentId, 1, {
        ...snapshot,
        subnets: snapshot.subnets.filter((s) => s.id !== removed.id),
        privateEndpointSubnetIds: snapshot.privateEndpointSubnetIds.filter(
          (id) => id !== removed.id,
        ),
      });
      return {};
    },
  );
if (deploymentFixture)
  app.post("/fixture/held-expiry", async () => {
    const expiryDate = "2099-06-30";
    await withFixturePublicationLock(db, (transaction) =>
      transaction
        .insertInto("rule_base_value")
        .values({
          kind: "rule",
          id: "expiring-allow",
          first_version: 0,
          end_version: null,
          value: JSON.stringify({
            id: "expiring-allow",
            name: "Expiring allow",
            source: [zone.id],
            destination: [zone.id],
            service: [anyService.id],
            action: "allow",
            enabled: true,
            comment: "",
            ticketReference: "",
            owner: { kind: "group", id: "fixture-owners" },
            expiryDate,
          }),
        })
        .execute(),
    );
    const { recordHeldExpiry } =
      await import("../packages/db/test/expiry-access-fixture.ts");
    await recordHeldExpiry(
      db,
      tenantId,
      "expiring-allow",
      expiryDate,
      "closingToolPath",
    );
    return {};
  });

if (inboxProposals) {
  app.post("/fixture/inventory-adopt", async () => {
    await saveNetworkRead(db, zone.environmentId, 1, {
      vnets: [
        {
          id: zone.vnetId,
          name: "fixture",
          region: "eastus",
          addressSpaces: ["10.0.0.0/16"],
          peerings: [],
        },
      ],
      subnets: [
        {
          id: zone.subnetId,
          vnetId: zone.vnetId,
          name: "app-subnet",
          region: "eastus",
          prefixes: ["10.0.4.0/24"],
          privateEndpointNetworkPolicies: "Enabled",
          privateEndpointIps: [],
          nsgId: zone.managedNsgId,
          reasons: [],
        },
      ],
      networkInterfaces: [],
      privateEndpoints: [],
      privateEndpointSubnetIds: [],
    });
    return {};
  });
  app.post("/fixture/inventory-adopt-unavailable", async () => {
    await saveNetworkRead(db, zone.environmentId, 1, null);
    return {};
  });
  app.post("/fixture/inventory-adopt-worker", async () => {
    await submitPreparedExpiries(
      db,
      tenantId,
      () => Promise.resolve({ blocked: false, findings: [] }),
      fixturePaths,
    );
    return {};
  });
  await app.ready();
  await runRuleExpiry(db, {
    tenantId,
    publicOrigin: origin,
    accessContact: "access@example.test",
  });
  const preparation = { checked: false };
  for (let attempt = 0; !preparation.checked; attempt++) {
    if (attempt === 50)
      throw new Error("Expiry fixture submission did not become ready");
    if (attempt > 0) await delay(100);
    await submitPreparedExpiries(db, tenantId, () => {
      preparation.checked = true;
      return Promise.resolve({ blocked: false, findings: [] });
    });
  }
}

provider.listen(identityPort, "127.0.0.1");
await app.listen({ host: "127.0.0.1", port: appPort });

async function stop() {
  provider.close();
  await fixtureGit?.close();
  await stopDrift?.();
  await stopRecovery?.();
  await app.close();
  if (scheduleWorker !== runtime) await scheduleWorker.destroy();
  if (runtime !== db) await runtime.destroy();
  await db.destroy();
  if (certificateDir) await rm(certificateDir, { recursive: true });
  if (isolated) {
    await withFixtureSchemaLock(isolated, "drop", (transaction) =>
      transaction.schema.dropSchema(schema).cascade().execute(),
    );
    await restricted?.dropRoles(isolated);
    await isolated.destroy();
  }
}
let shutdown: Promise<void> | undefined;
function requestStop() {
  shutdown ??= stop().finally(() => {
    if (process.connected) process.disconnect();
  });
  return shutdown;
}
process.on("SIGINT", () => void requestStop());
process.on("SIGTERM", () => void requestStop());
process.once("disconnect", () => void requestStop());
process.on("message", (message: unknown) => {
  if (message === "stop") void requestStop();
});
if (process.send) {
  if (process.connected) {
    process.send(schema, (error: Error | null) => {
      if (error) void requestStop();
    });
  } else void requestStop();
}
