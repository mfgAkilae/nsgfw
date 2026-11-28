import {
  policyGate,
  policyPrecheck,
} from "../apps/server/dist/policy-precheck.js";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "node:http";
import { buildAppServer } from "../apps/server/dist/http.js";
import {
  migrate,
  openDatabase,
  saveNetworkRead,
  runRuleExpiry,
  submitPreparedExpiries,
} from "../packages/db/dist/index.js";
import { seedCoverage, coverageGroup, homeVnet } from "./coverage-fixture.ts";
import {
  ruleBaseSchema,
  anyService,
  type Zone,
} from "../packages/model/dist/index.js";
import { createTranslationSnapshot } from "../packages/engine/dist/index.js";
import { importFixture, vnetId, group } from "./onboarding-fixture.ts";

const deploymentFixture = process.argv.includes("--deployments");
const adminSetup = process.argv.includes("--admin-setup");
const inboxFixture = process.argv.includes("--inbox");
const versionFixture = inboxFixture || process.argv.includes("--versions");
const policyFixture = process.argv.includes("--policy");
const onboarding = policyFixture || process.argv.includes("--onboarding");
const settings = process.argv.includes("--settings");
const coverage = process.argv.includes("--coverage");
const appPort = inboxFixture
  ? Number(process.env.INBOX_FIXTURE_PORT ?? 18108)
  : policyFixture
    ? Number(process.env.POLICY_FIXTURE_PORT ?? 18106)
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
                ? Number(process.env.VERSIONS_PORT ?? 18084)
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
    (path) => [path, randomUUID()] as const,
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
    settings)
    ? openDatabase(databaseUrl, "migrate")
    : undefined;
const schema = "browser_versions_" + randomUUID().replaceAll("-", "");
const fixtureUrl = new URL(databaseUrl);
if (isolated) {
  await isolated.schema.createSchema(schema).execute();
  fixtureUrl.searchParams.set("options", "-c search_path=" + schema);
}
const db = openDatabase(fixtureUrl.href, "migrate");
await migrate(db);
if (versionFixture || policyFixture)
  await db
    .updateTable("instance_commit_policy")
    .set({ sharing_enabled: true })
    .execute();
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
    deploymentFixture || versionFixture
      ? network + "virtualNetworks/fixture"
      : coverage || settings
        ? homeVnet
        : onboarding
          ? vnetId
          : "vnet-a",
  subnetId:
    deploymentFixture || versionFixture
      ? network + "virtualNetworks/fixture/subnets/app-subnet"
      : onboarding
        ? vnetId + "/subnets/subnet-a"
        : "subnet-a",
  managedNsgId:
    deploymentFixture || versionFixture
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
        nsgId: onboarding ? zone.managedNsgId : null,
      }),
    })
    .onConflict((oc) =>
      oc.columns(["environment_id", "kind", "resource_id"]).doNothing(),
    )
    .execute();
  await db
    .insertInto("rule_base_value")
    .values({
      kind: "zone",
      id: zone.id,
      first_version: 0,
      end_version: null,
      value: JSON.stringify(zone),
    })
    .onConflict((oc) => oc.columns(["kind", "id", "first_version"]).doNothing())
    .execute();
  if (versionFixture)
    await db
      .insertInto("environment_member")
      .values({
        environment_id: zone.environmentId,
        resource: "/subscriptions/" + subscription,
      })
      .onConflict((c) => c.doNothing())
      .execute();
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
      rules: inboxFixture ? [expiredDeny] : [],
    });
    const snapshot = createTranslationSnapshot(base, {
      applicationGatewayV2SubnetIds: [],
      outsideZonePrefixes: [],
      privateEndpointSubnetIds: [],
    });
    await db
      .insertInto("legacy_version_translation")
      .values({
        version: 0,
        inventory: JSON.stringify(snapshot.inventory),
        nsgs: JSON.stringify(snapshot.nsgs),
        usage: JSON.stringify(snapshot.usage),
      })
      .execute();
    if (inboxFixture) {
      await db
        .insertInto("rule_base_value")
        .values({
          kind: "rule",
          id: expiredDeny.id,
          first_version: 0,
          end_version: null,
          value: JSON.stringify(expiredDeny),
        })
        .execute();
      await db
        .insertInto("deployed_state")
        .values({
          kind: "nsg",
          environment_id: zone.environmentId,
          resource_id: zone.managedNsgId,
          value: JSON.stringify(snapshot.nsgs[0]),
        })
        .execute();
      await db
        .updateTable("instance_commit_policy")
        .set({ approval_level: "none" })
        .execute();
    }
  }

  if (coverage || settings) await seedCoverage(db, zone);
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
    await db
      .insertInto("rule_base_value")
      .values({
        kind: "rule",
        id: rule.id,
        value: JSON.stringify(rule),
        first_version: 0,
        end_version: null,
      })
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
    await db
      .insertInto("environment_member")
      .values({
        environment_id: zone.environmentId,
        resource: "/subscriptions/aaa00000-0000-4000-8000-000000000002",
      })
      .execute();
    const snapshot = importFixture();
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
let stopRecovery: (() => Promise<void>) | undefined;
if (deploymentFixture) {
  const { seedDeploymentView } =
    await import("../packages/db/test/deployment-view-fixture.ts");
  const resources = { nsg: zone.managedNsgId, subnet: zone.subnetId };
  await seedDeploymentView(
    db,
    tenantId,
    zone.environmentId,
    zone.id,
    zone.vnetId,
    resources,
  );
  const { startBrowserRecovery } =
    await import("./deployment-retry-fixture.ts");
  stopRecovery = await startBrowserRecovery(
    db,
    tenantId,
    zone,
    subscription,
    offlineAccess,
  );
}
const runtime = runtimeUrl ? openDatabase(runtimeUrl) : db;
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
const app = await buildAppServer(undefined, {
  ...(plannedPolicies
    ? { checkPlannedPolicies: plannedPolicies }
    : versionFixture
      ? {
          checkPlannedPolicies: () =>
            Promise.resolve({ blocked: false, findings: [] }),
        }
      : {}),
  paths: [
    {
      source: { address: "192.0.2.4" },
      destination: { address: "198.51.100.53" },
      protocol: "udp" as const,
      port: 53,
    },
  ],
  commitPrecheck: plannedPolicies
    ? policyGate(plannedPolicies)
    : () => Promise.resolve(null),
  db: runtime,
  origin,
  tenantId,
  azure: offlineAccess,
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

if (inboxFixture) {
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
  await stopRecovery?.();
  await app.close();
  if (runtime !== db) await runtime.destroy();
  await db.destroy();
  if (isolated) {
    await isolated.schema.dropSchema(schema).cascade().execute();
    await isolated.destroy();
  }
}
process.once("SIGINT", () => void stop());
process.once("SIGTERM", () => void stop());
