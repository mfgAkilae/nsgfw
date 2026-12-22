import { addWorkloads } from "../../../e2e/onboarding-fixture.js";
import {
  onboardingCandidate,
  pinnedInventory,
} from "../../../packages/db/src/zone-onboarding.js";
import { deploymentFixture } from "../../../packages/azure/test/deployment-fixture.js";
import { fakeCredential } from "../../../packages/azure/test/inventory-fixture.js";
import { armDeploymentJobs } from "../src/arm-deployment.js";
import { terraformGithubJobs } from "../src/terraform-github.js";
import { terraformGitFixture } from "./terraform-git-fixture.js";
import { armSecurityRules, expandPreviewNsgs } from "@nsgfw/engine";
import { driftFixture } from "../../../packages/azure/test/drift-fixture.js";
import { driftJobs } from "../src/drift-worker.js";
import { azureRead, azureEnvironmentAccess, deploymentArm } from "@nsgfw/azure";
import { sharedReadBudget } from "@nsgfw/db";
import {
  applyFacts,
  pollFacts,
} from "../../../packages/db/src/inventory-delta.js";
import {
  addSecondZone,
  inventory,
  subscriptionId,
} from "./publication-fixture.js";
import { createHash, randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { sql, type KyselyPlugin } from "kysely";
import { readFile, writeFile } from "node:fs/promises";
import { configureAlerts } from "./alert-fixture.js";
import {
  deliverDueAlerts,
  migrate,
  migrateJobQueue,
  openDatabase,
  runArmDeployment,
  runDriftCheck,
  runRuleExpiry,
  saveNetworkRead,
  submitPreparedExpiries,
  publishApprovedExpiries,
  type DriftReader,
} from "@nsgfw/db";
import type { NetworkObservation } from "@nsgfw/model/inventory";
import {
  address,
  app,
  db,
  previous036Module,
  previous039aModule,
  attemptIncompleteOnboarding,
  schema,
  tenantId,
  envId,
  origin,
  session,
  zone,
  allowCommit,
  approvalKey,
  readyPreview,
  expireWhileBlocked,
  post,
  edit,
  options,
  restartServer,
  workspace,
} from "./publication-fixture.js";

function observed(): NetworkObservation {
  const subnet = {
    id: zone.subnetId,
    vnetId: zone.vnetId,
    name: "edge",
    region: "eastus",
    prefixes: ["10.0.4.0/24"],
    privateEndpointNetworkPolicies: "Enabled" as const,
    privateEndpointIps: [],
    nsgId: zone.managedNsgId,
    reasons: [],
  };
  return {
    vnets: [
      {
        id: zone.vnetId,
        name: "estate",
        region: "eastus",
        addressSpaces: ["10.0.0.0/16"],
        peerings: [],
      },
    ],
    subnets: [
      subnet,
      {
        ...subnet,
        id: subnet.id + "-idle",
        prefixes: ["10.0.7.0/24"],
        nsgId: null,
      },
    ],
    networkInterfaces: [],
    privateEndpoints: [],
    privateEndpointSubnetIds: [],
  };
}
function changePrefix(network: NetworkObservation, prefix: string) {
  const subnet = network.subnets.find((s) => s.id === zone.subnetId);
  if (!subnet) throw new Error("Missing fixture subnet");
  subnet.prefixes = [prefix];
}
async function poll(
  network: NetworkObservation,
  publishedWorker = { db, run: runDriftCheck },
) {
  await sql`update drift_check set polled_through=null,reconciled_through=null`.execute(
    db,
  );
  const reader: DriftReader = {
    authorize: async () => {},
    authorizeMembership: async () => {},
    inventory: () => Promise.resolve(network),
    changes: () => Promise.resolve(new Set()),
    observe: () => Promise.resolve([]),
    securityLayers: () =>
      Promise.resolve({
        avnm: new Map(),
        nic: new Map(),
        applicability: new Map(),
      }),
  };
  await publishedWorker.run(publishedWorker.db, tenantId, envId, reader);
}
const proposals = () =>
  sql<{
    id: string;
    revision: number;
  }>`select id,revision from change_set s where inventory_adopt is not null and not discarded and not exists(select from version_commit where set_id=s.id)`.execute(
    db,
  );
const externalAsgId = zone.managedNsgId.replace(
  /networksecuritygroups\/[^/]+$/i,
  "applicationsecuritygroups/aks",
);
function externalAsgNetwork(crossVnet = false) {
  const network = observed();
  const [prefix] = zone.prefixes;
  const [subnet, idle] = network.subnets;
  if (!prefix || !subnet || !idle)
    throw new Error("Missing ASG fixture subnet");
  changePrefix(network, prefix);
  if (crossVnet) {
    const [local] = network.vnets;
    if (!local) throw new Error("Missing fixture VNet");
    const remote = { ...local, id: local.id + "-member", name: "members" };
    const suffix = idle.id.slice(local.id.length);
    idle.vnetId = remote.id;
    idle.id = remote.id + suffix;
    network.vnets.push(remote);
  }
  network.externalAsgs = [
    {
      id: externalAsgId,
      ipv6OnlyMemberIds: [],
      members: [
        {
          id: externalAsgId.replace(
            "/applicationsecuritygroups/",
            "/networkinterfaces/",
          ),
          addresses: [{ subnetId: idle.id, address: "10.0.7.5" }],
        },
      ],
    },
  ];
  return network;
}

const putExternalAsg = async (
  cookies: Parameters<typeof workspace>[0],
  asgId: string,
) =>
  app.inject({
    url: "/api/objects/addresses/aks",
    method: "PUT",
    headers: { origin },
    cookies,
    payload: {
      token: (await workspace(cookies)).token,
      verb: "create",
      object: { kind: "externalAsg", id: "aks", name: "AKS nodes", asgId },
    },
  });

it("publishes pinned Managed ASG memberships and plans member steps after a scoped REST review", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  const network = externalAsgNetwork();
  const idle = network.subnets[1];
  if (!idle) throw new Error("Missing fixture subnet");
  addWorkloads(network, zone.subnetId, idle.id);
  await saveNetworkRead(db, envId, 1, network);
  const baseline = await edit(admin, "initial", "Initial inventory", "create", {
    enabled: false,
  });
  expect((await post(app, admin, baseline)).statusCode).toBe(201);
  const catalog = (
    await app.inject({ url: "/api/objects/workloads", cookies: admin })
  ).json<{ workload: import("@nsgfw/model").Workload }[]>();
  expect(catalog.map((c) => c.workload.name).sort()).toEqual([
    "private-db",
    "web-primary",
    "web-second",
  ]);
  const nic = catalog.find((c) => c.workload.name === "web-primary")?.workload;
  const pe = catalog.find(
    (c) => c.workload.kind === "privateEndpoint",
  )?.workload;
  if (!nic || !pe) throw new Error("Missing workload candidates");
  const put = async (
    cookies: typeof admin,
    workloads: unknown[],
    verb = "create",
    name = "Payments",
  ) =>
    app.inject({
      method: "PUT",
      url: "/api/objects/addresses/payments",
      cookies,
      headers: { origin },
      payload: {
        token: (await workspace(cookies)).token,
        verb,
        object: { id: "payments", name, kind: "managedAsg", workloads },
      },
    });
  const limited = randomUUID();
  await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by)
    values(${tenantId},${"zone:" + zone.id},'user',${limited},'editor','test')`.execute(
    db,
  );
  const scoped = await session(limited, false);
  const restricted = await app.inject({
    url: "/api/objects/workloads",
    cookies: scoped,
  });
  expect(restricted.statusCode).toBe(200);
  expect(restricted.body).toContain(pe.id);
  expect((await put(scoped, [pe.id])).statusCode).toBe(200);
  const created = await put(admin, [
    { ...nic, managedAsgId: "forged", addresses: [] },
    pe.id,
  ]);
  expect(created.statusCode, created.body).toBe(200);
  expect(created.body).not.toContain("forged");
  await expect
    .poll(
      async () =>
        (
          await app.inject({
            url: "/api/change-sets/current/preview",
            cookies: admin,
          })
        ).json<{ summary: { reason: string } | null }>().summary?.reason,
      { timeout: 10000 },
    )
    .toBe("managedAsgWriterRequired");
  await db
    .insertInto("permission_check")
    .values({
      environment_id: envId,
      scope: "/subscriptions/" + subscriptionId,
      role: "Writer",
      asg_writer: JSON.stringify({ missing: [], unverified: [] }),
      missing: [],
      unverified: [],
    })
    .execute();
  const draft = await edit(admin, "access", "Payments access", "create", {
    source: ["payments"],
    destination: [zone.id],
    action: "allow",
  });
  const get = () =>
    app.inject({
      url:
        "/api/change-sets/" +
        draft.setId +
        "/previews/" +
        String(draft.revision),
      cookies: admin,
    });
  const preview = (await get()).json<{
    artifact: import("@nsgfw/engine").DraftPreview;
  }>().artifact;
  expect(preview.status).toBe("ready");
  if (preview.status !== "ready") throw new Error("Preview blocked");
  const asgId = externalAsgId.replace(/aks$/, "asg-payments-estate");
  expect(preview.preview.managedAsgs).toMatchObject([
    { kind: "added", after: { id: asgId, members: [{ id: nic.id }] } },
  ]);
  const inbound = preview.preview.nsgs.flatMap(
    (n: { rules: unknown[] }) => n.rules,
  );
  expect(JSON.stringify(inbound)).toContain(asgId);
  expect(JSON.stringify(inbound)).toContain("10.26.3.4");
  const fresh = structuredClone(network);
  const config = fresh.networkInterfaces.find((n) => n.name === "web-primary")
    ?.ipConfigurations[0];
  if (!config) throw new Error("Missing fixture configuration");
  config.address = "10.26.2.99";
  await saveNetworkRead(db, envId, 1, fresh);
  expect((await get()).json<{ artifact: unknown }>().artifact).toEqual(preview);
  const counts = async () =>
    (
      await sql`select (select count(*) from version_commit) as versions,
    (select count(*) from arm_deployment) as jobs`.execute(db)
    ).rows;
  const reviewedCounts = await counts();
  for (const invalidation of ["writer", "owner"] as const) {
    let checked = false;
    await restartServer("app", {
      commitPrecheck: async () => {
        checked = true;
        await db.transaction().execute(async (trx) => {
          await sql`select pg_advisory_xact_lock(1314080582,66)`.execute(trx);
          if (invalidation === "writer")
            await sql`update permission_check set asg_writer=null where environment_id=${envId}`.execute(
              trx,
            );
          else
            await sql`delete from environment_member where environment_id=${envId} and resource=${"/subscriptions/" + subscriptionId}`.execute(
              trx,
            );
        });
        return null;
      },
    });
    const changed = await post(app, admin, draft);
    expect(checked).toBe(true);
    expect(changed.statusCode, changed.body).toBe(409);
    expect(changed.json()).toMatchObject({
      reason:
        invalidation === "writer"
          ? "managedAsgWriterRequired"
          : "inventoryChanged",
    });
    expect(await counts()).toEqual(reviewedCounts);
    if (invalidation === "writer")
      await sql`update permission_check set asg_writer='{"missing":[],"unverified":[]}' where environment_id=${envId} and role='Writer'`.execute(
        db,
      );
    else
      await sql`insert into environment_member(resource,environment_id) values(${"/subscriptions/" + subscriptionId},${envId})`.execute(
        db,
      );
  }
  await restartServer("app", {});
  const committed = await post(app, admin, draft);
  expect(committed.statusCode, committed.body).toBe(201);
  const retained = await db
    .selectFrom("rule_base_value")
    .select(["value", "managed_asg"])
    .where("kind", "=", "managedAddress")
    .where("id", "=", "payments")
    .executeTakeFirstOrThrow();
  expect(retained.value).toEqual({ id: "payments" });
  expect(JSON.stringify(retained.managed_asg)).toContain("10.26.2.10");
  expect(JSON.stringify(retained.managed_asg)).not.toContain("10.26.2.99");
  const fake = deploymentFixture(zone.subnetId),
    budget = sharedReadBudget(db);
  const read = azureRead(
    fakeCredential,
    budget,
    driftFixture(zone.subnetId).transport,
  );
  await armDeploymentJobs(
    db,
    tenantId,
    azureEnvironmentAccess(tenantId, read),
    deploymentArm(fakeCredential, budget, fake.transport),
    options.commitPrecheck,
  ).deploy(tenantId, envId);
  expect(fake.writes).toEqual([]);
  // The member steps are planned: the ASG first, then the join, then the
  // NSG write that references it. Azure lacks the network interface, so the
  // Deployment pre-check stops before any write.
  expect(
    (
      await sql`select id from arm_resource_write where version=2 order by position`.execute(
        db,
      )
    ).rows,
  ).toEqual([
    { id: "asg:" + asgId },
    { id: "nic1:" + nic.id },
    { id: "nsg:" + zone.managedNsgId.toLowerCase() },
  ]);
  expect(
    (
      await sql`select status,error from arm_deployment where version=2`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ status: "failed", error: "Drift: " + nic.id }]);
  const renamed = await put(admin, [nic.id, pe.id], "edit", "Renamed");
  expect(renamed.statusCode, renamed.body).toBe(200);
  expect(renamed.body).toContain(asgId);
  expect(renamed.body).not.toContain("10.26.2.99");
  const managed = (response: typeof renamed) =>
    response
      .json<{ objects: { id: string; workloads: { id: string }[] }[] }>()
      .objects.find((o) => o.id === "payments");
  const original = managed(renamed);
  expect(original?.workloads.map((w) => w.id)).toContain(nic.id);
  const removed = await put(admin, [pe.id], "edit", "Renamed");
  expect(removed.statusCode, removed.body).toBe(200);
  expect(managed(removed)?.workloads.map((w) => w.id)).toEqual([pe.id]);
  const restored = await put(admin, [nic.id, pe.id], "edit", "Renamed");
  expect(restored.statusCode, restored.body).toBe(200);
  expect(managed(restored)).toEqual(original);
}, 30000);

it("persists both Rule directions for two Managed ASGs and the IP-only endpoint Zone through REST", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  await addSecondZone("endpoint-zone", "strict", true);
  const endpointSubnet = zone.subnetId + "-b";
  const network = externalAsgNetwork(true);
  const [local, remote] = network.subnets;
  if (!local || !remote) throw Error("Missing VNet subnets");
  network.subnets.push({
    ...local,
    id: endpointSubnet,
    name: "endpoint-zone",
    prefixes: ["10.0.1.0/24"],
    nsgId: zone.managedNsgId + "-b",
    privateEndpointIps: ["10.0.1.4"],
  });
  addWorkloads(network, zone.subnetId, endpointSubnet);
  for (const nic of network.networkInterfaces) {
    const config = nic.ipConfigurations[0];
    if (!config) throw Error("Missing synthetic IP configuration");
    if (nic.name === "web-second") {
      config.subnetId = remote.id;
      config.address = "10.0.7.11";
    }
    if (nic.name === "web-primary") config.address = "10.0.0.10";
    if (nic.name === "endpoint-interface") config.address = "10.0.1.4";
  }
  // Use the same compatibility and PE facts that an Inventory publication pins.
  const pinned = applyFacts(
    inventory,
    [],
    pollFacts(network, [subscriptionId]).facts,
  );
  expect(pinned.subnets?.find((s) => s.id === zone.subnetId)).toMatchObject({
    vnetId: zone.vnetId,
    asgUnsupported: false,
    privateEndpointIps: [],
  });
  expect(pinned.privateEndpointSubnetIds).toEqual([endpointSubnet]);
  await sql`update legacy_version_translation set inventory=${JSON.stringify(pinned)}::jsonb where version=0`.execute(
    db,
  );
  await saveNetworkRead(db, envId, 1, network);
  await sql`insert into permission_check(environment_id,scope,role,missing,unverified,asg_writer) values
    (${envId},${"/subscriptions/" + subscriptionId},'Writer','{}','{}','{"missing":[],"unverified":[]}')`.execute(
    db,
  );
  const catalog = (
    await app.inject({ url: "/api/objects/workloads", cookies: admin })
  ).json<{ workload: import("@nsgfw/model").Workload }[]>();
  const pe = catalog.find(
    (c) => c.workload.kind === "privateEndpoint",
  )?.workload;
  if (!pe) throw Error("Missing PE");
  const put = async (cookies: typeof admin, id: string, workloads: string[]) =>
    app.inject({
      url: "/api/objects/addresses/" + id,
      method: "PUT",
      headers: { origin },
      cookies,
      payload: {
        token: (await workspace(cookies)).token,
        verb: "create",
        object: { id, name: id, kind: "managedAsg", workloads },
      },
    });
  const limited = randomUUID(),
    scoped = await session(limited, false);
  await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by)
    values(${tenantId},${"zone:" + zone.id},'user',${limited},'editor','fixture')`.execute(
    db,
  );
  const foreign = await put(scoped, "external-endpoint", [pe.id]);
  expect(foreign.statusCode, foreign.body).toBe(200);
  await readyPreview(scoped);
  const foreignState = await workspace(scoped);
  if (!foreignState.changeSet) throw Error("Missing scoped Change set");
  const denied = await post(app, scoped, {
    setId: foreignState.changeSet.id,
    revision: foreignState.changeSet.revision,
    token: foreignState.token,
    description: "Draft across Scopes",
  });
  expect(denied.statusCode, denied.body).toBe(403);
  expect(denied.json()).toMatchObject({
    reason: "editorRequired",
    scopes: ["zone:endpoint-zone"],
  });
  const mixed = await put(
    admin,
    "estate",
    catalog.map((c) => c.workload.id),
  );
  expect(mixed.statusCode, mixed.body).toBe(200);
  const zoneIds = [zone.id, "endpoint-zone"];
  await edit(
    admin,
    "to-zones",
    "Inbound",
    "create",
    { source: ["estate"], destination: zoneIds, action: "allow" },
    false,
  );
  const request = await edit(admin, "from-zones", "Outbound", "create", {
    source: zoneIds,
    destination: ["estate"],
    action: "allow",
  });
  const fetched = await app.inject({
    url:
      "/api/change-sets/" +
      request.setId +
      "/previews/" +
      String(request.revision),
    cookies: admin,
  });
  const artifact = fetched.json<{
    artifact: import("@nsgfw/engine").DraftPreview;
  }>().artifact;
  expect(artifact.status).toBe("ready");
  if (artifact.status !== "ready") throw Error("Missing ready artifact");
  const groups =
    artifact.preview.managedAsgs?.flatMap((c) =>
      "after" in c ? [c.after] : [],
    ) ?? [];
  expect(groups).toHaveLength(2);
  expect(groups.flatMap((g) => g.members.map((w) => w.kind))).toEqual([
    "nic",
    "nic",
  ]);
  const localAsg = groups.find((g) => g.vnetId === zone.vnetId)?.id;
  const remoteAsg = groups.find((g) => g.vnetId === remote.vnetId)?.id;
  if (!localAsg || !remoteAsg) throw Error("Missing VNet groups");
  expect(artifact.preview.privateEndpoints).toMatchObject([
    { kind: "added", after: { member: { id: pe.id } } },
  ]);
  const published = await post(app, admin, request);
  expect(published.statusCode, published.body).toBe(201);
  const stored = await db
    .selectFrom("version_translation")
    .select("nsgs")
    .where("version", "=", published.json<{ number: number }>().number)
    .executeTakeFirstOrThrow();
  for (const nsg of [zone.managedNsgId, zone.managedNsgId + "-b"]) {
    const planned = expandPreviewNsgs(artifact.preview).find(
      (n) => n.managedNsgId === nsg,
    );
    const saved = stored.nsgs.find((n) => n.managedNsgId === nsg);
    if (!planned || !saved) throw Error("Missing Zone translation");
    for (const [direction, side, ruleId] of [
      ["inbound", "source", "to-zones"],
      ["outbound", "destination", "from-zones"],
    ] as const) {
      const rows = planned.rules.flatMap((change) =>
        "after" in change &&
        change.after.direction === direction &&
        change.after.rule.origin?.kind === "rule" &&
        change.after.rule.origin.ruleId === ruleId
          ? [change.after.rule]
          : [],
      );
      const values = rows.flatMap((row) => row[side]);
      if (nsg === zone.managedNsgId) expect(values).toContain(localAsg);
      else {
        expect(values).not.toContain(localAsg);
        expect(values).toContain("10.0.0.10");
      }
      expect(values).not.toContain(remoteAsg);
      expect(values).toEqual(expect.arrayContaining(["10.0.7.11", "10.0.1.4"]));
      const committed = saved[direction].filter(
        (row) => row.origin.kind === "rule" && row.origin.ruleId === ruleId,
      );
      expect(rows.toSorted((a, b) => a.name.localeCompare(b.name))).toEqual(
        committed.toSorted((a, b) => a.name.localeCompare(b.name)),
      );
    }
  }
}, 45000);

it("authors an External ASG through REST and keeps new member IPs out of unrelated Commits until Adopt", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  const network = externalAsgNetwork(true);
  const external = network.externalAsgs?.[0];
  if (!external) throw new Error("Missing External ASG fixture");
  const instance = await db
    .selectFrom("nsgfw_instance")
    .select("id")
    .executeTakeFirstOrThrow();
  external.owner = randomUUID().toUpperCase();
  const managedAsgId = externalAsgId + "-our-own";
  network.externalAsgs?.push({
    ...external,
    id: managedAsgId,
    owner: instance.id.toUpperCase(),
  });
  await poll(network);
  expect(
    (await putExternalAsg(admin, externalAsgId + "-unknown")).statusCode,
  ).toBe(422);
  expect((await putExternalAsg(admin, managedAsgId)).statusCode).toBe(422);
  const created = await putExternalAsg(admin, externalAsgId.toUpperCase());
  expect(created.statusCode, created.body).toBe(200);
  const draft = await edit(admin, "access", "AKS access", "create", {
    source: ["aks"],
    destination: [zone.id],
    action: "allow",
  });
  const committed = await post(app, admin, draft);
  expect(committed.statusCode, committed.body).toBe(201);
  const translation = (version: number) =>
    db
      .selectFrom("version_translation")
      .select(["inventory", "nsgs"])
      .where("version", "=", version)
      .executeTakeFirstOrThrow();
  const before = await translation(1);
  expect(
    before.nsgs[0]?.inbound.some((r) => r.source.includes("10.0.7.5")),
  ).toBe(true);

  const asg = network.externalAsgs?.[0];
  const idle = network.subnets[1];
  if (!asg || !idle) throw new Error("Missing ASG fixture");
  asg.members.push({
    id:
      externalAsgId.replace(
        "/applicationsecuritygroups/",
        "/networkinterfaces/",
      ) + "-second",
    addresses: [{ subnetId: idle.id, address: "10.0.7.6" }],
  });
  await poll(network);
  const [adopt] = (await proposals()).rows;
  expect(adopt).toBeDefined();
  const unrelated = await edit(admin, "unrelated", "Unrelated", "create", {
    enabled: false,
  });
  const independent = await post(app, admin, unrelated);
  expect(independent.statusCode, independent.body).toBe(201);
  expect((await translation(2)).inventory.externalAsgs).toEqual(
    before.inventory.externalAsgs,
  );
  expect((await translation(2)).nsgs).toEqual(before.nsgs);
  if (!adopt) throw new Error("Missing ASG Adopt");
  await expect
    .poll(
      async () => {
        await submitPreparedExpiries(
          db,
          tenantId,
          options.checkPlannedPolicies,
          options.paths,
        );
        const reviews = await app.inject({
          url: "/api/change-sets/reviews",
          cookies: admin,
        });
        return reviews
          .json<{ id: string; canClaim: boolean }[]>()
          .find((r) => r.id === adopt.id)?.canClaim;
      },
      { timeout: 10000 },
    )
    .toBe(true);
  const claimed = await app.inject({
    url: "/api/instance/inventory-adopt/" + adopt.id + "/claim",
    method: "POST",
    headers: { origin },
    cookies: admin,
  });
  expect(claimed.statusCode, claimed.body).toBe(200);
  const current = (
    await app.inject({
      url: "/api/change-sets/current/preview",
      cookies: admin,
    })
  ).json<{ revision: number; token: string }>();
  const adopted = await post(app, admin, {
    revision: current.revision,
    token: current.token,
    setId: adopt.id,
    description: "Adopt AKS members",
  });
  expect(adopted.statusCode, adopted.body).toBe(201);
  expect(
    (await translation(3)).nsgs[0]?.inbound.some((r) =>
      r.source.includes("10.0.7.6"),
    ),
  ).toBe(true);
  expect((await translation(1)).inventory.externalAsgs).toEqual(
    before.inventory.externalAsgs,
  );
}, 30000);

async function publishExternalAsgRule(crossVnet: boolean) {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  const network = externalAsgNetwork(crossVnet);
  await poll(network);
  const inventoryBaseline = await edit(
    admin,
    "baseline",
    "Adopt neutral subnet facts",
    "create",
    {
      enabled: false,
    },
  );
  const synchronized = await post(app, admin, inventoryBaseline);
  expect(synchronized.statusCode, synchronized.body).toBe(201);
  if (!crossVnet) {
    const limited = randomUUID();
    await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by)
    values(${tenantId},${"zone:" + zone.id},'user',${limited},'editor','fixture')`.execute(
      db,
    );
    const scopedDraft = await putExternalAsg(
      await session(limited, false),
      externalAsgId,
    );
    expect(scopedDraft.statusCode, scopedDraft.body).toBe(200);
  }
  const created = await putExternalAsg(admin, externalAsgId);
  expect(created.statusCode, created.body).toBe(200);
  const draft = await edit(admin, "access", "Same VNet AKS access", "create", {
    source: ["aks"],
    destination: [zone.id],
    action: "allow",
  });
  const storedPreview = await app.inject({
    url: `/api/change-sets/${draft.setId}/previews/${String(draft.revision)}`,
    cookies: admin,
  });
  expect(storedPreview.statusCode, storedPreview.body).toBe(200);
  expect(storedPreview.json()).toMatchObject({
    artifact: {
      status: "ready",
      plan: { writes: [{ resourceId: zone.managedNsgId, kind: "updateNsg" }] },
      preview: { nsgs: [{ managedNsgId: zone.managedNsgId }] },
    },
  });
  expect(storedPreview.body).toContain(crossVnet ? "10.0.7.5" : externalAsgId);
  const committed = await post(app, admin, draft);
  expect(committed.statusCode, committed.body).toBe(201);

  const fake = deploymentFixture(zone.subnetId);
  fake.control.visible = true;
  fake.control.synchronous = true;
  const baseline = await db
    .selectFrom("deployed_state")
    .select("value")
    .where("resource_id", "=", zone.managedNsgId)
    .executeTakeFirstOrThrow();
  if (!("managedNsgId" in baseline.value))
    throw new Error("Missing deployed NSG");
  const previous = {
    kind: "nsg" as const,
    rules: armSecurityRules(baseline.value),
    tags: { "nsgfw-zone": zone.id },
    location: "eastus",
    flushConnection: false,
  };
  await db
    .updateTable("deployed_state")
    .set({ arm_state: JSON.stringify(previous) })
    .where("resource_id", "=", zone.managedNsgId)
    .execute();
  fake.resources.set(zone.managedNsgId, {
    id: zone.managedNsgId,
    etag: '"baseline"',
    location: "eastus",
    tags: previous.tags,
    properties: {
      securityRules: previous.rules,
      provisioningState: "Succeeded",
      flushConnection: false,
    },
  });
  return { fake, storedPreview };
}

it("publishes a same-VNet External ASG through REST and plans only the ARM NSG write", async () => {
  const { fake, storedPreview } = await publishExternalAsgRule(false);
  const permissionReader = driftFixture(zone.subnetId);
  const budget = sharedReadBudget(db);
  const read = azureRead(fakeCredential, budget, permissionReader.transport);
  await armDeploymentJobs(
    db,
    tenantId,
    azureEnvironmentAccess(tenantId, read),
    deploymentArm(fakeCredential, budget, fake.transport),
    options.commitPrecheck,
  ).deploy(tenantId, envId);
  expect(fake.writes).toEqual([zone.managedNsgId]);
  const rules = fake.resources.get(zone.managedNsgId)?.properties.securityRules;
  const selector = { sourceApplicationSecurityGroups: [{ id: externalAsgId }] };
  expect(JSON.stringify(rules)).toContain(
    JSON.stringify(selector).slice(1, -1),
  );
  const evidence = process.env.NSGFW_120_EVIDENCE;
  if (evidence)
    await writeFile(
      evidence,
      JSON.stringify(
        {
          preview: storedPreview.json<unknown>(),
          puts: fake.history.filter(({ method }) => method === "PUT"),
          rules,
        },
        null,
        2,
      ) + "\n",
    );
}, 30000);

it("marks the expiry of an allow Rule as closing next to an External ASG reference", async () => {
  await publishExternalAsgRule(false);
  const admin = await session(randomUUID());
  const temporary = await edit(admin, "temporary", "Temporary", "create", {
    source: [zone.id],
    destination: [zone.id],
    action: "allow",
    expiryDate: "2099-03-15",
  });
  const committed = await post(app, admin, temporary);
  expect(committed.statusCode, committed.body).toBe(201);
  await runRuleExpiry(
    db,
    {
      tenantId,
      publicOrigin: origin,
      accessContact: options.accessContact,
      paths: options.paths,
    },
    new Date("2099-03-16T00:00:00Z"),
  );
  expect(
    (
      await sql`select actor_id,terraform_close_only from version_commit order by number desc limit 2`.execute(
        db,
      )
    ).rows,
  ).toEqual([
    { actor_id: "tool:rule-expiry", terraform_close_only: true },
    { actor_id: expect.any(String) as string, terraform_close_only: false },
  ]);
}, 30000);

it.each([false, true])(
  "publishes the Version-pinned External ASG in the Terraform NSG contract (IP fallback: %s)",
  async (crossVnet) => {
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
    const { fake } = await publishExternalAsgRule(crossVnet);
    // The worker's next observation may differ from the published Version.
    const changed = externalAsgNetwork(crossVnet);
    changed.externalAsgs = [];
    const { revision } = await db
      .selectFrom("environment")
      .select("revision")
      .where("id", "=", envId)
      .executeTakeFirstOrThrow();
    await saveNetworkRead(db, envId, revision, changed);
    expect(
      (
        await db
          .selectFrom("network_observation")
          .select("snapshot")
          .where("environment_id", "=", envId)
          .executeTakeFirstOrThrow()
      ).snapshot?.externalAsgs,
    ).toEqual([]);
    const subnet = fake.resources.get(zone.subnetId);
    if (!subnet) throw Error("Missing deployed subnet");
    subnet.properties.networkSecurityGroup = { id: zone.managedNsgId };
    const { git } = terraformGitFixture();
    const worker = terraformGithubJobs(db, tenantId, git, {
      get: (id) => Promise.resolve(fake.resources.get(id) ?? null),
    });
    await worker.deploy(tenantId, envId);
    await worker.deploy(tenantId, envId);
    expect(git.publish).toHaveBeenCalledTimes(1);
    const contract = git.publish.mock.calls[0]?.[1].files.get(
      "nsgfw.contract.json",
    );
    if (!contract) throw Error("Missing Terraform Data contract");
    const result = JSON.parse(contract) as {
      nsgs: Record<
        string,
        { securityRules: { properties: Record<string, unknown> }[] }
      >;
      asgs: object;
      asgMemberships: object;
    };
    expect(result.asgs).toEqual({});
    expect(result.asgMemberships).toEqual({});
    const rules = result.nsgs[zone.managedNsgId.toLowerCase()]?.securityRules;
    if (!rules) throw Error("Missing Terraform NSG rules");
    if (crossVnet) {
      expect(JSON.stringify(rules)).toContain("10.0.7.5");
      expect(JSON.stringify(rules)).not.toContain(externalAsgId);
    } else {
      expect(
        rules.map((rule) => rule.properties.sourceApplicationSecurityGroups),
      ).toContainEqual([{ id: externalAsgId }]);
    }
    expect(fake.writes).toEqual([]);
  },
  30000,
);

it("carries PostgreSQL Flexible Server ASG restrictions into a first-onboarding pin", async () => {
  const network = externalAsgNetwork();
  const [, candidate] = network.subnets;
  const [vnet] = network.vnets;
  const [group] = zone.vnetId.split("/providers/");
  if (!candidate || !vnet || !group)
    throw new Error("Missing onboarding subnet");
  candidate.asgUnsupported = true;
  vnet.dnsServers = [];
  network.naming = { subscriptions: {}, resourceGroups: [group], nsgIds: [] };
  const { revision } = await db
    .selectFrom("environment")
    .select("revision")
    .where("id", "=", envId)
    .executeTakeFirstOrThrow();
  await saveNetworkRead(db, envId, revision, network);
  const inventory = {
    applicationGatewayV2SubnetIds: [],
    outsideZonePrefixes: [],
  };
  const next = await onboardingCandidate(
    db,
    tenantId,
    envId,
    candidate.id,
    inventory,
    [],
  );
  expect(next?.pins.subnet?.asgUnsupported).toBe(true);
  if (!next) throw new Error("Missing candidate");
  const pinned = pinnedInventory(inventory, [zone], [next.pins]);
  expect(
    pinned.subnets?.find((subnet) => subnet.id === candidate.id),
  ).toMatchObject({ asgUnsupported: true });
});

it.runIf(!!process.env.NSGFW_039A_ROOT)(
  "fences the compiled 039a reader and publisher after ASG-capable data appears",
  { timeout: 30000, meta: { from039a: true } },
  async () => {
    const network = externalAsgNetwork();
    const legacy = (await import(
      previous039aModule("packages/db/dist/index.js")
    )) as typeof import("@nsgfw/db");
    const { commitVersion: legacyCommit } = (await import(
      previous039aModule("packages/db/dist/versions.js")
    )) as typeof import("../../../packages/db/src/versions.js");
    const connection = legacy.openDatabase(address.href);
    try {
      const adminId = randomUUID();
      const admin = await session(adminId);
      await allowCommit(admin);
      const { revision } = await db
        .selectFrom("environment")
        .select("revision")
        .where("id", "=", envId)
        .executeTakeFirstOrThrow();
      const legacyWorker = { db: connection, run: legacy.runDriftCheck };
      await poll(observed(), legacyWorker);
      await legacy.saveNetworkRead(connection, envId, revision, observed());
      const previous = await edit(admin, "legacy", "Legacy draft", "create", {
        enabled: false,
      });
      const published = await post(app, admin, previous);
      expect(published.statusCode, published.body).toBe(201);

      const ledger = async () =>
        (
          await sql<{
            name: string;
            timestamp: string;
          }>`select name,timestamp from kysely_migration order by timestamp,name collate "C"`.execute(
            db,
          )
        ).rows;
      const original = await ledger();
      expect(original.at(-1)?.name).toBe("039a-rule-base-generation");
      await migrate(db);
      const upgraded = await ledger();
      expect(upgraded.slice(0, original.length)).toEqual(original);
      expect(upgraded.slice(original.length).map(({ name }) => name)).toEqual([
        "039b-external-asg",
        "039c-managed-asg",
        "040-terraform-github",
        "040b-terraform-settings",
        "040c-terraform-bootstrap",
        "040d-terraform-publication-grants",
        "041-alert-notifications",
        "042-asg-member-steps",
        "043-precheck-waivers",
        "044-terraform-drift",
        "045-terraform-azure-devops",
        "046-asg-auto-adopt",
        "047-asg-membership-drift",
        "048-preview-member-writes",
        "049-terraform-drift-console",
        "050-preview-settings",
        "051-pe-dualstack-adopt",
        "052-terraform-managed-asg",
        "053-member-barriers",
        "054-recovery-automerge",
        "055-terraform-member-imports",
        "056-preview-address-lists",
        "057-nsg-barriers",
        "059-left-members",
        "060-handover-markers",
      ]);
      await restartServer("app", {});
      await saveNetworkRead(db, envId, revision, network);
      await expect(
        legacy.saveNetworkRead(connection, envId, revision, observed()),
      ).rejects.toThrow(/ASG-capable/);
      await expect(poll(observed(), legacyWorker)).rejects.toThrow(
        /ASG-capable/,
      );
      const stored = await db
        .selectFrom("network_observation")
        .select("snapshot")
        .where("environment_id", "=", envId)
        .executeTakeFirstOrThrow();
      expect(stored.snapshot?.externalAsgs).toEqual(network.externalAsgs);

      const withCatalog = await edit(
        admin,
        "catalog",
        "Publish catalog",
        "create",
        { enabled: false },
      );
      const currentPublished = await post(app, admin, withCatalog);
      expect(currentPublished.statusCode, currentPublished.body).toBe(201);
      const pending = await edit(admin, "pending", "Pending draft", "create", {
        enabled: false,
      });
      const previousRequest = legacyCommit(
        connection,
        {
          id: adminId,
          name: "039a publisher",
          sessionHash: createHash("sha256")
            .update(admin["__Host-nsgfw-session"])
            .digest("base64url"),
        },
        { ...options, publicOrigin: origin },
        pending,
        options.commitPrecheck,
      );
      // A previous binary can reject the new Preview before reaching the publication trigger.
      const previousResult = await Promise.allSettled([previousRequest]);
      expect(
        previousResult[0].status === "rejected" ||
          previousResult[0].value.status !== 201,
      ).toBe(true);
      await expect(
        attemptIncompleteOnboarding(pending, 3, undefined, true),
      ).rejects.toThrow(/ASG-capable publisher/);
      const versions = await db
        .selectFrom("version_translation")
        .select(["version", "inventory"])
        .where("version", ">=", 2)
        .execute();
      expect(versions).toHaveLength(1);
      expect(versions[0]?.inventory.externalAsgs).toMatchObject(
        network.externalAsgs ?? [],
      );
    } finally {
      await connection.destroy();
    }
  },
);

it.runIf(!!process.env.NSGFW_039A_ROOT)(
  "publishes with the compiled 039a API after an empty External ASG poll, until the first ASG is observed",
  { timeout: 30000, meta: { from039a: true } },
  async () => {
    const admin = await session(randomUUID());
    await allowCommit(admin);
    await migrate(db);
    const { revision } = await db
      .selectFrom("environment")
      .select("revision")
      .where("id", "=", envId)
      .executeTakeFirstOrThrow();
    await saveNetworkRead(db, envId, revision, {
      ...observed(),
      externalAsgs: [],
    });
    const draft = await edit(admin, "plain", "Ordinary Rule", "create", {
      enabled: false,
    });
    const result = await post(app, admin, draft);
    expect(result.statusCode, result.body).toBe(201);

    const next = await edit(admin, "next", "Next Rule", "create", {
      enabled: false,
    });
    await saveNetworkRead(db, envId, revision, externalAsgNetwork());
    const denied = await post(app, admin, next);
    expect(denied.statusCode).not.toBe(201);
    await expect(
      attemptIncompleteOnboarding(next, 2, undefined, true),
    ).rejects.toThrow(/ASG-capable publisher/);
    const versions = await sql<{
      number: number;
    }>`select number from version_commit order by number`.execute(db);
    expect(versions.rows).toEqual([{ number: 1 }]);
  },
);

it("keeps an impactful inventory delta in Review across restarts and commits independent neutral facts", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  const network = observed();
  await poll(network);
  const first = (await proposals()).rows;
  expect(first).toHaveLength(1);
  await restartServer("app", {});
  await poll(network);
  expect((await proposals()).rows).toEqual(first);
  const ordinary = await edit(
    admin,
    "neutral",
    "Independent change",
    "create",
    { enabled: false },
  );
  expect((await post(app, admin, ordinary)).statusCode).toBe(201);
  const pinned = (
    await db
      .selectFrom("version_translation")
      .selectAll()
      .where("version", "=", 1)
      .executeTakeFirstOrThrow()
  ).inventory;
  expect(pinned.subnets?.find((s) => s.id === zone.subnetId)?.prefixes).toEqual(
    zone.prefixes,
  );
  expect(pinned.subnets?.find((s) => s.id.endsWith("-idle"))?.prefixes).toEqual(
    ["10.0.7.0/24"],
  );
  const [set] = (await proposals()).rows;
  if (!set) throw Error("Missing Adopt");
  await expect
    .poll(
      async () => {
        await submitPreparedExpiries(
          db,
          tenantId,
          options.checkPlannedPolicies,
          options.paths,
        );
        return (
          await app.inject({ url: "/api/change-sets/reviews", cookies: admin })
        )
          .json<{ id: string; canClaim: boolean }[]>()
          .some((r) => r.id === set.id && r.canClaim);
      },
      { timeout: 10000 },
    )
    .toBe(true);
  await publishApprovedExpiries(db, options, options.commitPrecheck);
  expect((await proposals()).rows).toHaveLength(1);
  const limited = randomUUID();
  await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by) values(${tenantId},'instance','user',${limited},'viewer','fixture')`.execute(
    db,
  );
  const claim = (cookies: typeof admin) =>
    app.inject({
      url: "/api/instance/inventory-adopt/" + set.id + "/claim",
      method: "POST",
      headers: { origin },
      cookies,
    });
  const viewer = await session(limited, false);
  const inboxRows = async (cookies: typeof admin) => {
    const response = await app.inject({ url: "/api/me/inbox", cookies });
    expect(response.statusCode, response.body).toBe(200);
    return response
      .json<{ id: string; kind: string }[]>()
      .filter((row) => row.id === set.id);
  };
  expect(await inboxRows(viewer)).toEqual([]);
  const editorGroup = randomUUID();
  await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by) values(${tenantId},'instance','group',${editorGroup},'editor','fixture')`.execute(
    db,
  );
  const groupEditor = await session(limited, false, [editorGroup]);
  expect(await inboxRows(groupEditor)).toHaveLength(1);
  await session(limited, false, []);
  expect(await inboxRows(groupEditor)).toEqual([]);
  expect(await inboxRows(admin)).toEqual([
    { id: set.id, kind: "inventoryAdopt", canTakeOver: true },
  ]);
  const submission = async () =>
    (
      await sql`select revision, policy_pending from change_set_submission where set_id=${set.id}`.execute(
        db,
      )
    ).rows;
  const submitted = await submission();
  expect(submitted).toEqual([
    { revision: set.revision, policy_pending: false },
  ]);
  await saveNetworkRead(db, envId, 1, null);
  const invalid = await claim(admin);
  expect(invalid.statusCode, invalid.body).toBe(409);
  expect((await proposals()).rows).toEqual([set]);
  expect(await submission()).toEqual(submitted);
  expect(await inboxRows(admin)).toEqual([]);
  await poll(network);
  expect((await proposals()).rows).toEqual([set]);
  expect(await inboxRows(admin)).toEqual([
    { id: set.id, kind: "inventoryAdopt", canTakeOver: true },
  ]);
  expect((await claim(viewer)).statusCode).toBe(403);
  await session(limited, false, [editorGroup]);
  expect(await inboxRows(viewer)).toHaveLength(1);
  const taken = await claim(viewer);
  expect(taken.statusCode, taken.body).toBe(200);
  expect(
    (await inboxRows(viewer)).some((row) => row.kind === "inventoryAdopt"),
  ).toBe(false);
  const detail = await app.inject({
    url: "/api/change-sets/" + set.id + "/previews/" + String(set.revision),
    cookies: viewer,
  });
  expect(
    detail.json<{ openAdoptZones: { id: string; name: string }[] }>()
      .openAdoptZones,
  ).toEqual([{ id: zone.id, name: zone.name }]);
  const current = (
    await app.inject({
      url: "/api/change-sets/current/preview",
      cookies: viewer,
    })
  ).json<{ revision: number; token: string }>();
  const committed = await post(app, viewer, {
    setId: set.id,
    revision: current.revision,
    token: current.token,
    description: "Adopt Azure inventory",
  });
  expect(committed.statusCode, committed.body).toBe(201);
  await poll(network);
  expect((await proposals()).rows).toEqual([]);
  const after = await db
    .selectFrom("version_translation")
    .select("inventory")
    .where("version", "=", 2)
    .executeTakeFirstOrThrow();
  expect(
    after.inventory.subnets?.find((s) => s.id === zone.subnetId)?.prefixes,
  ).toEqual(["10.0.4.0/24"]);
}, 30000);

it.each(["management", "inbox"] as const)(
  "locks the selected draft before a lower-ID Inventory proposal on %s takeover",
  async (route) => {
    const person = randomUUID();
    const editor = await session(person);
    await allowCommit(editor);
    await poll(observed());
    const [proposal] = (await proposals()).rows;
    if (!proposal) throw new Error("Missing Inventory proposal");
    await expect
      .poll(
        async () => {
          await submitPreparedExpiries(
            db,
            tenantId,
            options.checkPlannedPolicies,
            options.paths,
          );
          const response = await app.inject({
            url: "/api/me/inbox",
            cookies: editor,
          });
          return response
            .json<{ id: string }[]>()
            .some((entry) => entry.id === proposal.id);
        },
        { timeout: 10000 },
      )
      .toBe(true);

    // A fixed UUID keeps the selected draft after every generated proposal in PostgreSQL order.
    const draft = "ffffffff-ffff-ffff-ffff-ffffffffffff";
    await sql`insert into change_set(id,tenant_id,owner_id,base_version)
      select ${draft},${tenantId},${person},max(number) from rule_base_version`.execute(
      db,
    );
    await sql`insert into current_change_set(tenant_id,owner_id,set_id) values(${tenantId},${person},${draft})
      on conflict (tenant_id,owner_id) do update set set_id=excluded.set_id, token=excluded.token`.execute(
      db,
    );
    const current = await app.inject({
      url: "/api/change-sets",
      cookies: editor,
    });
    const { token } = current.json<{ token: string }>();
    const takeOver = async () =>
      (
        await app.inject({
          url:
            route === "management"
              ? "/api/change-sets/" + proposal.id + "/take-over"
              : "/api/instance/inventory-adopt/" + proposal.id + "/claim",
          method: "POST",
          cookies: editor,
          headers: { origin },
          ...(route === "management" && { payload: { token } }),
        })
      ).statusCode;
    let pending: Promise<number> | undefined;
    try {
      await db.transaction().execute(async (holder) => {
        const pid = (
          await sql<{
            pid: number;
          }>`select pg_backend_pid() as pid from change_set
          where id=${draft} for no key update`.execute(holder)
        ).rows[0]?.pid;
        if (!pid) throw new Error("Missing locked draft");
        pending = takeOver();
        await expect
          .poll(
            async () =>
              (
                await sql<{ waiting: boolean }>`select exists(
          select from pg_stat_activity where ${pid}::int=any(pg_blocking_pids(pid))
        ) as waiting`.execute(db)
              ).rows[0]?.waiting,
          )
          .toBe(true);
        await sql`select id from change_set where id=${proposal.id} for update nowait`.execute(
          holder,
        );
      });
    } finally {
      await pending;
    }
    expect(await pending).toBe(route === "management" ? 204 : 200);
  },
  30000,
);

it.each(["session", "membership"] as const)(
  "leaves Adopt ownership and selection unchanged when %s expires during Claim",
  async (expiry) => {
    const admin = await session(randomUUID());
    await allowCommit(admin);
    const id = randomUUID();
    const group = randomUUID();
    await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by)
      values(${tenantId},'instance','group',${group},'editor','fixture')`.execute(
      db,
    );
    const editor = await session(id, false, [group]);
    const draft = await edit(
      editor,
      "parked",
      "Keep this draft selected",
      "create",
    );
    await poll(observed());
    const [proposal] = (await proposals()).rows;
    if (!proposal) throw new Error("Missing Adopt proposal");
    await expect
      .poll(
        async () => {
          await submitPreparedExpiries(
            db,
            tenantId,
            options.checkPlannedPolicies,
            options.paths,
          );
          const response = await app.inject({
            url: "/api/me/inbox",
            cookies: editor,
          });
          expect(response.statusCode, response.body).toBe(200);
          return response
            .json<{ id: string }[]>()
            .some((entry) => entry.id === proposal.id);
        },
        { timeout: 10000 },
      )
      .toBe(true);
    const state = async () => ({
      owner: (
        await db
          .selectFrom("change_set")
          .select("owner_id")
          .where("id", "=", proposal.id)
          .executeTakeFirstOrThrow()
      ).owner_id,
      selection: (
        await sql`select set_id,token from current_change_set where tenant_id=${tenantId} and owner_id=${id}`.execute(
          db,
        )
      ).rows,
      audit: (
        await sql`select id from audit_entry where action='claimInventoryAdopt' and result='success' and subject=${proposal.id}`.execute(
          db,
        )
      ).rows,
    });
    const before = await state();
    expect(before).toMatchObject({
      owner: "tool:inventory-adopt",
      selection: [{ set_id: draft.setId }],
      audit: [],
    });
    const claim = (cookies: typeof editor) =>
      app.inject({
        url: "/api/instance/inventory-adopt/" + proposal.id + "/claim",
        method: "POST",
        headers: { origin },
        cookies,
      });
    const response = await expireWhileBlocked(
      { id, cookies: editor },
      expiry,
      sql`select from change_set where id=${proposal.id} for update`,
      () => claim(editor),
    );
    expect(await state()).toEqual(before);
    expect(response.statusCode, response.body).toBe(404);

    const fresh = await session(id, false, [group]);
    const claimed = await claim(fresh);
    expect(claimed.statusCode, claimed.body).toBe(200);
    expect(await state()).toMatchObject({
      owner: id,
      selection: [{ set_id: proposal.id }],
      audit: [expect.anything()],
    });
  },
  30000,
);

/** The subscription of the fixture Zone leaves its Environment. For a re-home
 * a second Environment holds it and has read the network. */
async function leaveEnvironment(
  network: NetworkObservation,
  action: "forget" | "rehome",
) {
  let destination: string | undefined;
  const membership = await db
    .selectFrom("environment_member")
    .selectAll()
    .where("environment_id", "=", envId)
    .executeTakeFirstOrThrow();
  await db
    .deleteFrom("environment_member")
    .where("environment_id", "=", envId)
    .execute();
  // The Environment check marks a read of the old subscriptions incomplete.
  await sql`update network_observation set complete=false where environment_id=${envId}`.execute(
    db,
  );
  if (action === "rehome") {
    destination = randomUUID();
    const old = await db
      .selectFrom("environment")
      .selectAll()
      .where("id", "=", envId)
      .executeTakeFirstOrThrow();
    await db
      .insertInto("environment")
      .values({
        ...old,
        id: destination,
        name: "New Environment",
        scope: JSON.stringify(old.scope),
      })
      .execute();
    await db
      .insertInto("environment_member")
      .values({ ...membership, environment_id: destination })
      .execute();
    const reader: DriftReader = {
      authorize: async () => {},
      authorizeMembership: async () => {},
      inventory: () => Promise.resolve(network),
      changes: () => Promise.resolve(new Set()),
      observe: () => Promise.resolve([]),
      securityLayers: () =>
        Promise.resolve({
          avnm: new Map(),
          nic: new Map(),
          applicability: new Map(),
        }),
    };
    await runDriftCheck(db, tenantId, destination, reader);
  }
  return destination;
}

it.each(["remove", "forget", "rehome"] as const)(
  "resolves a verified inventory flag through a reviewed %s",
  async (action) => {
    const admin = await session(randomUUID());
    await allowCommit(admin);
    const network = observed();
    let destination: string | undefined;
    if (action === "remove") {
      await poll({ ...network, subnets: [] });
    } else {
      destination = await leaveEnvironment(network, action);
    }
    expect((await proposals()).rows).toHaveLength(0);
    const url = "/api/zones/" + zone.id + "/removal";
    const inspect = (await app.inject({ url, cookies: admin })).json<{
      token: string;
      flag: { reason: string; destination?: string };
    }>();
    expect(inspect.flag.reason).toBe(
      action === "remove" ? "subnetDeleted" : "subscriptionLeft",
    );
    const stage = await app.inject({
      url,
      method: "POST",
      cookies: admin,
      headers: { origin },
      payload: {
        token: inspect.token,
        resolution: action,
        removeReferences: true,
      },
    });
    expect(stage.statusCode, stage.body).toBe(204);
    const current = async () =>
      (
        await app.inject({
          url: "/api/change-sets/current/preview",
          cookies: admin,
        })
      ).json<{
        setId: string;
        revision: number;
        token: string;
      }>();
    await readyPreview(admin);
    const { setId, revision, token } = await current();
    const review = (
      await app.inject({
        url: "/api/change-sets/" + setId + "/previews/" + String(revision),
        cookies: admin,
      })
    ).json<{ artifact: { plan: { writes: { kind: string }[] } } }>();
    expect(review.artifact.plan.writes.map((w) => w.kind)).toEqual(
      action === "remove" ? ["deleteNsg"] : [],
    );
    const result = await post(app, admin, {
      setId,
      revision,
      token,
      description: action + " flagged Zone",
    });
    expect(result.statusCode, result.body).toBe(201);
    const active = await db
      .selectFrom("rule_base_value")
      .select("value")
      .where("kind", "=", "zone")
      .where("end_version", "is", null)
      .execute();
    if (action === "rehome")
      expect(active).toMatchObject([
        { value: { id: zone.id, environmentId: destination } },
      ]);
    else expect(active).toHaveLength(0);
    const checkpoints = await db
      .selectFrom("deployed_state")
      .select(["environment_id", "resource_id"])
      .execute();
    if (action === "forget") expect(checkpoints).toHaveLength(0);
    if (action === "rehome")
      expect(checkpoints.every((c) => c.environment_id === destination)).toBe(
        true,
      );
  },
);

it.each(["forget", "rehome"] as const)(
  "plans no member step for the Managed ASGs of a subscription that left, after a reviewed %s",
  async (action) => {
    const admin = await session(randomUUID());
    await allowCommit(admin);
    const network = externalAsgNetwork();
    const idle = network.subnets[1];
    if (!idle) throw new Error("Missing fixture subnet");
    addWorkloads(network, zone.subnetId, idle.id);
    await poll(network);
    await db
      .insertInto("permission_check")
      .values({
        environment_id: envId,
        scope: "/subscriptions/" + subscriptionId,
        role: "Writer",
        asg_writer: JSON.stringify({ missing: [], unverified: [] }),
        missing: [],
        unverified: [],
      })
      .execute();
    const nicId = network.networkInterfaces.find(
      (n) => n.name === "web-primary",
    )?.id;
    if (!nicId) throw new Error("Missing fixture network interface");
    const object = await app.inject({
      method: "PUT",
      url: "/api/objects/addresses/payments",
      cookies: admin,
      headers: { origin },
      payload: {
        token: (await workspace(admin)).token,
        verb: "create",
        object: {
          id: "payments",
          name: "Payments",
          kind: "managedAsg",
          workloads: [nicId],
        },
      },
    });
    expect(object.statusCode, object.body).toBe(200);
    const access = await edit(admin, "access", "Payments access", "create", {
      source: ["payments"],
      destination: [zone.id],
      action: "allow",
    });
    const published = await post(app, admin, access);
    expect(published.statusCode, published.body).toBe(201);
    // Its Deployment confirmed the Managed ASG and the membership.
    const asgId = externalAsgId.replace(/aks$/, "asg-payments-estate");
    const vnetId = zone.vnetId.toLowerCase();
    for (const [kind, id, value, state] of [
      [
        "asg",
        asgId,
        { id: asgId, environmentId: envId, vnetId, location: "eastus" },
        { kind: "asg", location: "eastus", tags: { "nsgfw-managed-by": "id" } },
      ],
      [
        "nic",
        nicId,
        {
          nicId,
          environmentId: envId,
          vnetId,
          ips: ["10.26.2.10"],
          asgs: [asgId],
          region: "eastus",
        },
        { kind: "nic", asgs: [asgId], managed: [asgId] },
      ],
    ] as const)
      await sql`insert into deployed_member(environment_id,kind,resource_id,value,arm_state)
        values(${envId},${kind},${id},${JSON.stringify(value)}::jsonb,${JSON.stringify(state)}::jsonb)`.execute(
        db,
      );
    const destination = await leaveEnvironment(network, action);
    const url = "/api/zones/" + zone.id + "/removal";
    const { token } = (await app.inject({ url, cookies: admin })).json<{
      token: string;
    }>();
    const stage = await app.inject({
      url,
      method: "POST",
      cookies: admin,
      headers: { origin },
      payload: { token, resolution: action, removeReferences: true },
    });
    expect(stage.statusCode, stage.body).toBe(204);
    await readyPreview(admin);
    const memberSteps = async (draft: { setId: string; revision: number }) =>
      (
        await app.inject({
          url:
            "/api/change-sets/" +
            draft.setId +
            "/previews/" +
            String(draft.revision),
          cookies: admin,
        })
      )
        .json<{ artifact: { plan: { writes: { kind: string }[] } } }>()
        .artifact.plan.writes.filter((w) =>
          ["createAsg", "deleteAsg", "updateNic"].includes(w.kind),
        );
    const draft = (
      await app.inject({
        url: "/api/change-sets/current/preview",
        cookies: admin,
      })
    ).json<{ setId: string; revision: number; token: string }>();
    expect(await memberSteps(draft)).toEqual([]);
    const result = await post(app, admin, {
      ...draft,
      description: action + " flagged Zone",
    });
    expect(result.statusCode, result.body).toBe(201);
    expect(
      (
        await sql`select environment_id environment,kind,value->>'environmentId' owner from deployed_member order by kind`.execute(
          db,
        )
      ).rows,
    ).toEqual(
      destination
        ? ["asg", "nic"].map((kind) => ({
            environment: destination,
            kind,
            owner: destination,
          }))
        : [],
    );
    const { rows: pins } = await sql<{
      owner: string;
    }>`select w->>'environmentId' owner from rule_base_value v,lateral jsonb_array_elements(v.managed_asg->'workloads') w
      where v.kind='managedAddress' and v.end_version is null`.execute(db);
    expect(pins).toEqual([{ owner: destination ?? envId }]);
    if (destination)
      await sql`update permission_check set environment_id=${destination} where environment_id=${envId}`.execute(
        db,
      );
    // The next Change set does not create the ASG in the old Environment.
    expect(
      await memberSteps(
        await edit(admin, "later", "Later Rule", "create", {
          source: ["payments"],
        }),
      ),
    ).toEqual([]);
  },
  30000,
);

it("prepares one scoped Adopt from fake ARM reads and denies a single-Zone editor after the other Zone changes", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  await addSecondZone("peer", "strict", true);
  const fake = driftFixture(zone.subnetId);
  const credential = {
    getToken: () =>
      Promise.resolve({
        token: "fake",
        expiresOnTimestamp: Date.now() + 60000,
      }),
  };
  const read = azureRead(credential, sharedReadBudget(db), fake.transport);
  const jobs = driftJobs(
    db,
    tenantId,
    azureEnvironmentAccess(tenantId, read),
    read,
    deploymentArm(credential, sharedReadBudget(db), fake.transport),
  );
  fake.inventoryRows.push(
    {
      id: "/subscriptions/" + subscriptionId,
      name: "test",
      type: "microsoft.resources/subscriptions",
    },
    {
      id: zone.vnetId,
      name: "estate",
      location: "eastus",
      type: "microsoft.network/virtualnetworks",
      properties: {
        addressSpace: { addressPrefixes: ["10.0.0.0/16"] },
        virtualNetworkPeerings: [],
        subnets: [zone.subnetId, zone.subnetId + "-b"].map((id, i) => ({
          id,
          name: id.split("/").at(-1),
          properties: {
            addressPrefix: "10.0." + String(i + 4) + ".0/24",
            privateEndpointNetworkPolicies: "Enabled",
          },
        })),
      },
    },
  );
  await jobs.observe(tenantId, envId);
  const [set] = (await proposals()).rows;
  expect(set).toBeDefined();
  if (!set) return;
  await expect
    .poll(
      async () => {
        await submitPreparedExpiries(
          db,
          tenantId,
          options.checkPlannedPolicies,
          options.paths,
        );
        return (
          await app.inject({ url: "/api/change-sets/reviews", cookies: admin })
        )
          .json<{ id: string; canClaim: boolean }[]>()
          .some((r) => r.id === set.id && r.canClaim);
      },
      { timeout: 10000 },
    )
    .toBe(true);
  const limited = randomUUID();
  await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by) values(${tenantId},${"zone:" + zone.id},'user',${limited},'editor','fixture')`.execute(
    db,
  );
  const cookies = await session(limited, false);
  const claim = () =>
    app.inject({
      url: "/api/instance/inventory-adopt/" + set.id + "/claim",
      method: "POST",
      headers: { origin },
      cookies,
    });
  expect((await claim()).statusCode).toBe(404);
  await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by) values(${tenantId},'zone:peer','user',${limited},'editor','fixture')`.execute(
    db,
  );
  expect((await claim()).statusCode).toBe(200);
  const current = (
    await app.inject({ url: "/api/change-sets/current/preview", cookies })
  ).json<{ revision: number; token: string }>();
  await sql`delete from scope_assignment where principal_id=${limited} and scope='zone:peer'`.execute(
    db,
  );
  const result = await post(app, cookies, {
    setId: set.id,
    revision: current.revision,
    token: current.token,
    description: "Adopt after revocation",
  });
  expect(result.statusCode, result.body).toBe(403);
  expect(
    (await db.selectFrom("rule_base_version").select("number").execute()).map(
      (v) => v.number,
    ),
  ).toEqual([0]);
});

it("publishes an approved four-eyes Adopt once and fences a stale claimed proposal", async () => {
  const admin = await session(randomUUID());
  const network = observed();
  await poll(network);
  const [set] = (await proposals()).rows;
  if (!set) throw Error("Missing proposal");
  await expect
    .poll(
      async () => {
        await submitPreparedExpiries(
          db,
          tenantId,
          options.checkPlannedPolicies,
          options.paths,
        );
        const path = "/api/change-sets/" + set.id;
        const key = await approvalKey(admin, path, set.revision);
        if (!key) return 404;
        return (
          await app.inject({
            url: path + "/decision",
            method: "POST",
            headers: { origin },
            cookies: admin,
            payload: {
              decision: "approve",
              revision: set.revision,
              approvalKey: key,
            },
          })
        ).statusCode;
      },
      { timeout: 10000 },
    )
    .toBe(204);
  await publishApprovedExpiries(db, options, options.commitPrecheck);
  await publishApprovedExpiries(db, options, options.commitPrecheck);
  expect(
    (
      await sql<{
        actor_id: string;
      }>`select actor_id from version_commit where set_id=${set.id}`.execute(db)
    ).rows,
  ).toEqual([{ actor_id: "tool:inventory-adopt" }]);
  await allowCommit(admin);
  changePrefix(network, "10.0.9.0/24");
  await poll(network);
  const [next] = (await proposals()).rows;
  if (!next) throw Error("Missing follow-up proposal");
  await expect
    .poll(
      async () => {
        await submitPreparedExpiries(
          db,
          tenantId,
          options.checkPlannedPolicies,
          options.paths,
        );
        return (
          await app.inject({
            url: "/api/instance/inventory-adopt/" + next.id + "/claim",
            method: "POST",
            headers: { origin },
            cookies: admin,
          })
        ).statusCode;
      },
      { timeout: 10000 },
    )
    .toBe(200);
  const current = (
    await app.inject({
      url: "/api/change-sets/current/preview",
      cookies: admin,
    })
  ).json<{ revision: number; token: string }>();
  changePrefix(network, "10.0.11.0/24");
  await poll(network);
  const stale = await post(app, admin, {
    setId: next.id,
    revision: current.revision,
    token: current.token,
    description: "Stale Adopt",
  });
  expect(stale.statusCode, stale.body).toBe(409);
  expect(stale.json()).toMatchObject({ reason: "inventoryChanged" });
});

it("publishes a proven closing Adopt under none after a restart without a claim or approval", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  const ordinary = await edit(
    admin,
    "egress",
    "Allow egress from Edge",
    "create",
    { action: "allow" },
  );
  expect((await post(app, admin, ordinary)).statusCode).toBe(201);
  const network = observed();
  changePrefix(network, "10.0.0.0/25");
  await poll(network);
  const [set] = (await proposals()).rows;
  if (!set) throw Error("Missing closing proposal");
  expect(
    (
      await sql<{
        closing: boolean;
      }>`select inventory_adopt @> '{"closesOnly":true}'::jsonb closing from change_set where id=${set.id}`.execute(
        db,
      )
    ).rows[0]?.closing,
  ).toBe(true);
  await restartServer("app", {});
  await expect
    .poll(
      async () => {
        await submitPreparedExpiries(
          db,
          tenantId,
          options.checkPlannedPolicies,
          options.paths,
        );
        await publishApprovedExpiries(db, options, options.commitPrecheck);
        return (
          await sql<{
            actor: string;
          }>`select actor_id actor from version_commit where set_id=${set.id}`.execute(
            db,
          )
        ).rows;
      },
      { timeout: 10000 },
    )
    .toEqual([{ actor: "tool:inventory-adopt" }]);
  await publishApprovedExpiries(db, options, options.commitPrecheck);
  expect((await proposals()).rows).toEqual([]);
  expect(
    (
      await sql`select from change_set_approval where set_id=${set.id}`.execute(
        db,
      )
    ).rows,
  ).toHaveLength(0);
});

const submissionOf = async (setId: string) =>
  (
    await sql<{
      revision: number;
      pending: boolean;
    }>`select revision,policy_pending pending from change_set_submission where set_id=${setId}`.execute(
      db,
    )
  ).rows;
async function submitAdopt(setId: string, revision: number) {
  await expect
    .poll(
      async () => {
        await submitPreparedExpiries(
          db,
          tenantId,
          options.checkPlannedPolicies,
          options.paths,
        );
        return submissionOf(setId);
      },
      { timeout: 10000 },
    )
    .toEqual([{ revision, pending: false }]);
}
const waitingAlerts = (sent: string[]) =>
  deliverDueAlerts(db, tenantId, (_channel, message) => {
    if (message.kind === "waitingChangeSet")
      sent.push(message.subject + " " + message.detail);
    return Promise.resolve();
  });

it("announces a reviewed Inventory Adopt once per Submission across a forced rebase", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  await configureAlerts(admin, { kind: "email", address: "ops@example.test" });
  await poll(observed());
  const [set] = (await proposals()).rows;
  if (!set) throw Error("Missing Adopt");
  await submitAdopt(set.id, set.revision);
  const sent: string[] = [];
  await waitingAlerts(sent);
  expect(sent).toEqual([set.id + " " + String(set.revision)]);
  const neutral = await edit(admin, "neutral", "Independent change", "create", {
    enabled: false,
  });
  expect((await post(app, admin, neutral)).statusCode).toBe(201);
  const [rebased] = (await proposals()).rows;
  expect(rebased?.id).toBe(set.id);
  if (!rebased || rebased.revision <= set.revision)
    throw Error("Adopt was not rebased");
  await submitAdopt(set.id, rebased.revision);
  await waitingAlerts(sent);
  expect(sent).toEqual([
    set.id + " " + String(set.revision),
    set.id + " " + String(rebased.revision),
  ]);
}, 30000);

it("lets the tool commit a proven closing Adopt without announcing a waiting Change set", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  await configureAlerts(admin, { kind: "email", address: "ops@example.test" });
  const ordinary = await edit(
    admin,
    "egress",
    "Allow egress from Edge",
    "create",
    { action: "allow" },
  );
  expect((await post(app, admin, ordinary)).statusCode).toBe(201);
  const network = observed();
  changePrefix(network, "10.0.0.0/25");
  await poll(network);
  const [set] = (await proposals()).rows;
  if (!set) throw Error("Missing closing proposal");
  await submitAdopt(set.id, set.revision);
  const sent: string[] = [];
  await waitingAlerts(sent);
  await publishApprovedExpiries(db, options, options.commitPrecheck);
  expect(
    (
      await sql<{
        actor: string;
      }>`select actor_id actor from version_commit where set_id=${set.id}`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ actor: "tool:inventory-adopt" }]);
  await waitingAlerts(sent);
  expect(sent).toEqual([]);
}, 30000);

it("keeps the queued NSG write skipped across worker restarts when its Zone subnet disappears", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  const change = await edit(admin, "egress", "Allow egress", "create", {
    action: "allow",
  });
  expect((await post(app, admin, change)).statusCode).toBe(201);
  const network = observed();
  await poll({ ...network, subnets: [] });
  const forbidden = () => {
    throw new Error("Attempted ARM access to held resource");
  };
  const run = () =>
    runArmDeployment(
      db,
      tenantId,
      envId,
      forbidden,
      forbidden,
      (writes) => {
        expect(
          writes.some(
            (w) =>
              w.resourceId.toLowerCase() === zone.managedNsgId.toLowerCase(),
          ),
        ).toBe(false);
        return Promise.resolve(null);
      },
      undefined,
      {},
    );
  await run();
  await restartServer("app", {});
  await run();
  const detail = await app.inject({
    url: "/api/deployments/" + envId + "/1",
    cookies: admin,
  });
  expect(detail.statusCode, detail.body).toBe(200);
  expect(
    detail.json<{ writes: { resourceId: string; status: string }[] }>().writes,
  ).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        resourceId: zone.managedNsgId,
        status: "skipped",
      }),
    ]),
  );
  expect(
    (
      await sql`select from arm_resource_write where environment_id=${envId} and (status<>'pending' or attempts>0)`.execute(
        db,
      )
    ).rows,
  ).toEqual([]);
});

function pauseQuery(fragment: string, armed = () => true) {
  let notify = () => {};
  let release = () => {};
  const arrived = new Promise<void>((resolve) => {
    notify = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queries = new Set<object>();
  const plugin: KyselyPlugin = {
    transformQuery({ node, queryId }) {
      if (armed() && JSON.stringify(node).includes(fragment))
        queries.add(queryId);
      return node;
    },
    async transformResult({ result, queryId }) {
      if (queries.delete(queryId)) {
        notify();
        await released;
      }
      return result;
    },
  };
  return { plugin, arrived, release };
}

it.runIf(!!process.env.NSGFW_036_ROOT)(
  "upgrades a serving 036 database and fences its resident worker and ordinary publisher",
  { meta: { from036: true }, timeout: 60000 },
  async () => {
    const old = (await import(
      previous036Module("packages/db/dist/index.js")
    )) as typeof import("@nsgfw/db");
    const { commitVersion: legacyCommit } = (await import(
      previous036Module("packages/db/dist/versions.js")
    )) as typeof import("../../../packages/db/src/versions.js");
    const oldHttp = (await import(
      previous036Module("apps/server/dist/http.js")
    )) as typeof import("../src/http.js");
    const api = "api_" + schema;
    const worker = "worker_" + schema;
    const combined = "combined_" + schema;
    const roles = sql.join([sql.id(api), sql.id(worker), sql.id(combined)]);
    const queue = "boss_" + schema;
    const { splitRoleGrants } = (await import(
      previous036Module("scripts/split-role-grants.ts")
    )) as typeof import("../../../scripts/split-role-grants.ts");
    const combinedGrants = (
      await readFile(
        new URL(previous036Module("scripts/grant-serving-roles.sql")),
        "utf8",
      )
    )
      .replaceAll(':"api_role"', '"' + combined + '"')
      .replaceAll(':"worker_role"', '"' + combined + '"');
    await sql.raw(await splitRoleGrants(api, worker, true)).execute(db);
    await sql`create role ${sql.id(combined)}`.execute(db);
    await sql.raw(combinedGrants).execute(db);
    const grantRole = (role: string) => {
      const url = new URL(address);
      url.searchParams.set(
        "options",
        "-c search_path=" + schema + " -c role=" + role,
      );
      return url.href;
    };
    const legacyApi = old.openDatabase(grantRole(api));
    const legacyWorker = old.openDatabase(grantRole(worker));
    const currentApi = openDatabase(grantRole(api));
    const currentWorker = openDatabase(grantRole(worker));
    const combinedWorker = openDatabase(grantRole(combined));
    try {
      await sql`grant usage on schema ${sql.id(schema)} to ${roles};
        grant select,insert on audit_entry to ${roles};
        grant select,update(delivered) on audit_stdout to ${roles};
        grant select,insert(tenant_id,object_id,refresh_until),update(groups,checked_at,refresh_until) on bearer_membership to ${roles};
        grant select on resource_drift,drift_check to ${roles};
        grant select,update(consumed) on drift_overwrite to ${sql.id(worker)};
        grant insert,update on drift_check to ${sql.id(worker)};
        grant insert,update,delete on resource_drift to ${sql.id(worker)};
        grant update(confirmed_at) on deployed_state to ${sql.id(worker)}`.execute(
        db,
      );
      await restartServer("app", { db: legacyApi }, oldHttp.buildAppServer);
      await restartServer("replica", { db: legacyApi }, oldHttp.buildAppServer);
      const adminId = randomUUID();
      const admin = await session(adminId);
      await allowCommit(admin);
      const first = await edit(admin, "egress", "Allow egress", "create", {
        action: "allow",
      });
      expect((await post(app, admin, first)).statusCode).toBe(201);
      const pending = await edit(
        admin,
        "later",
        "Independent change",
        "create",
        { enabled: false },
      );
      await old.migrateJobQueue(address.href, queue);
      await sql`insert into ${sql.table(queue + ".job")}(name,data) values('environment-permissions','{}')`.execute(
        db,
      );
      let upgraded = false;
      const writes: string[] = [];
      await old.runArmDeployment(
        legacyWorker,
        tenantId,
        envId,
        async (step, start) => {
          if ((await start("eastus")) === "ready")
            writes.push(step.resource_id);
          return { status: "retry", delay: 60000 };
        },
        () =>
          Promise.reject(new Error("The 036 worker must not verify a write")),
        async () => {
          expect(
            (
              await sql`select from arm_environment_lease where owner is not null and expires_at>clock_timestamp()`.execute(
                db,
              )
            ).rows,
          ).toHaveLength(1);
          await migrate(db);
          upgraded = true;
          await poll({ ...observed(), subnets: [] });
          expect(
            (
              await sql`select from inventory_zone_flag where zone=${zone.id}`.execute(
                db,
              )
            ).rows,
          ).toHaveLength(1);
          return null;
        },
      );
      expect(upgraded).toBe(true);
      expect(writes).toEqual([]);
      await migrateJobQueue(address.href, queue);
      expect(
        (
          await sql`select from ${sql.table(queue + ".job")} where name='environment-permissions'`.execute(
            db,
          )
        ).rows,
      ).toHaveLength(1);
      expect(
        (await sql`select from version_commit where number=1`.execute(db)).rows,
      ).toHaveLength(1);
      expect(
        (
          await sql`select has_table_privilege(${combined},'inventory_poll','INSERT') as combined,
        has_table_privilege(${api},'inventory_poll','INSERT') as api,
        has_table_privilege(${worker},'inventory_poll','INSERT') as worker,
        has_table_privilege(${worker},'change_set_coeditor','INSERT') as invite,
        has_table_privilege(${worker},'scheduled_commit','INSERT') as schedule`.execute(
            db,
          )
        ).rows,
      ).toEqual([
        {
          combined: true,
          api: false,
          worker: true,
          invite: false,
          schedule: false,
        },
      ]);
      const network = observed();
      const managed = network.subnets.find(
        (subnet) => subnet.id === zone.subnetId,
      );
      if (!managed) throw new Error("Missing managed fixture subnet");
      managed.prefixes = zone.prefixes;
      const { revision } = await db
        .selectFrom("environment")
        .select("revision")
        .where("id", "=", envId)
        .executeTakeFirstOrThrow();
      await saveNetworkRead(currentWorker, envId, revision, network);
      expect(
        (
          await sql`select from inventory_zone_flag where zone=${zone.id}`.execute(
            db,
          )
        ).rows,
      ).toHaveLength(0);
      await expect(
        legacyCommit(
          legacyApi,
          {
            id: adminId,
            name: "036 publisher",
            sessionHash: createHash("sha256")
              .update(admin["__Host-nsgfw-session"])
              .digest("base64url"),
          },
          { ...options, publicOrigin: origin },
          pending,
          options.commitPrecheck,
        ),
      ).rejects.toThrow("Commit requires inventory Adopt support");
      expect(
        (
          await sql`select from version_commit where set_id=${pending.setId}`.execute(
            db,
          )
        ).rows,
      ).toHaveLength(0);
      await restartServer("app", { db: currentApi });
      const committed = await post(app, admin, pending);
      expect(committed.statusCode, committed.body).toBe(201);
      const persisted = await db
        .selectFrom("version_translation")
        .select("inventory")
        .where("version", "=", 2)
        .executeTakeFirstOrThrow();
      expect(persisted.inventory.subnets?.map((subnet) => subnet.id)).toContain(
        zone.subnetId + "-idle",
      );

      const candidate = observed();
      changePrefix(candidate, "10.0.0.0/25");
      const newer = observed();
      changePrefix(newer, "10.0.0.0/26");
      const prepare = async () => {
        await saveNetworkRead(currentWorker, envId, revision, candidate);
        const [proposal] = (await proposals()).rows;
        if (!proposal) throw new Error("Missing closing Adopt");
        await expect
          .poll(
            async () => {
              await submitPreparedExpiries(
                currentWorker,
                tenantId,
                options.checkPlannedPolicies,
                options.paths,
              );
              return (
                await sql<{ ready: boolean }>`select not policy_pending as ready
            from change_set_submission where set_id=${proposal.id}`.execute(db)
              ).rows[0]?.ready;
            },
            { timeout: 10000 },
          )
          .toBe(true);
        return proposal.id;
      };
      const published = async (id: string) =>
        (await sql`select from version_commit where set_id=${id}`.execute(db))
          .rows;
      const publish = (worker: typeof currentWorker) =>
        publishApprovedExpiries(worker, options, options.commitPrecheck);
      const backendPid = async (connection: typeof currentWorker) => {
        const pid = (
          await sql<{ pid: number }>`select pg_backend_pid() pid`.execute(
            connection,
          )
        ).rows[0]?.pid;
        if (!pid) throw new Error("Missing PostgreSQL backend PID");
        return pid;
      };
      const waitForBlockedBackend = (pid: number, blocker: number) =>
        expect
          .poll(
            async () =>
              (
                await sql<{
                  waiting: boolean;
                }>`select ${blocker} = any(pg_blocking_pids(${pid})) as waiting`.execute(
                  db,
                )
              ).rows[0]?.waiting,
            { timeout: 1200 },
          )
          .toBe(true);

      const readerFirst = await prepare();
      await currentWorker.connection().execute(async (publisher) => {
        await legacyWorker.connection().execute(async (reader) => {
          const pid = await backendPid(publisher);
          const blocker = await backendPid(reader);
          const updated = pauseQuery("attempted_at");
          const reading = old.saveNetworkRead(
            reader.withPlugin(updated.plugin),
            envId,
            revision,
            newer,
          );
          let publishing: Promise<void> | undefined;
          try {
            await Promise.race([
              updated.arrived,
              reading.then(() => {
                throw new Error("Reader did not write an observation");
              }),
            ]);
            publishing = publish(publisher);
            await waitForBlockedBackend(pid, blocker);
          } finally {
            updated.release();
            await Promise.all([reading, publishing]);
          }
        });
      });
      expect(await published(readerFirst)).toHaveLength(0);
      await restartServer("app", { db: currentApi });
      await publish(combinedWorker);
      expect(await published(readerFirst)).toHaveLength(0);

      const publisherFirst = await prepare();
      await combinedWorker.connection().execute(async (publisher) => {
        await legacyWorker.connection().execute(async (reader) => {
          const pid = await backendPid(reader);
          const blocker = await backendPid(publisher);
          let stageOnePassed = false;
          const checked = pauseQuery(
            "p.current_adopt=s.id",
            () => stageOnePassed,
          );
          const publishing = publishApprovedExpiries(
            publisher.withPlugin(checked.plugin),
            options,
            async () => {
              const result = await options.commitPrecheck();
              stageOnePassed = true;
              return result;
            },
          );
          let reading: Promise<void> | undefined;
          try {
            await Promise.race([
              checked.arrived,
              publishing.then(() => {
                throw new Error("Publisher did not reach the inventory check");
              }),
            ]);
            reading = old.saveNetworkRead(reader, envId, revision, newer);
            await waitForBlockedBackend(pid, blocker);
          } finally {
            checked.release();
            await Promise.all([publishing, reading]);
          }
        });
      });
      expect(await published(publisherFirst)).toHaveLength(1);
      const committedInventory = await db
        .selectFrom("version_translation")
        .select("inventory")
        .where("version", "=", 3)
        .executeTakeFirstOrThrow();
      expect(
        committedInventory.inventory.subnets?.find(
          ({ id }) => id === zone.subnetId,
        )?.prefixes,
      ).toEqual(["10.0.0.0/25"]);
      const restarted = openDatabase(grantRole(worker));
      try {
        await publish(restarted);
        expect(await published(publisherFirst)).toHaveLength(1);
      } finally {
        await restarted.destroy();
      }

      changePrefix(candidate, "10.0.0.0/24");
      const human = await prepare();
      const claimed = await app.inject({
        url: "/api/instance/inventory-adopt/" + human + "/claim",
        method: "POST",
        headers: { origin },
        cookies: admin,
      });
      expect(claimed.statusCode, claimed.body).toBe(200);
      const state = (
        await app.inject({
          url: "/api/change-sets/current/preview",
          cookies: admin,
        })
      ).json<{ setId: string; revision: number; token: string }>();
      expect(state.setId).toBe(human);
      const result = await post(app, admin, {
        setId: human,
        revision: state.revision,
        token: state.token,
        description: "Human Adopt through the restricted API",
      });
      expect(result.statusCode, result.body).toBe(201);
    } finally {
      await restartServer("app", {});
      await restartServer("replica", {});
      await Promise.all([
        legacyApi.destroy(),
        legacyWorker.destroy(),
        currentApi.destroy(),
        currentWorker.destroy(),
        combinedWorker.destroy(),
      ]);
      await sql`drop schema if exists ${sql.id(queue)} cascade; drop owned by ${roles}; drop role ${roles}`.execute(
        db,
      );
    }
  },
);

it("dismisses a rejected inventory Adopt once and does not regenerate the same cause", async () => {
  const owner = await session(randomUUID());
  const network = observed();
  await poll(network);
  const [proposal] = (await proposals()).rows;
  if (!proposal) throw Error("Missing inventory proposal");
  const path = "/api/change-sets/" + proposal.id;
  await expect
    .poll(
      async () => {
        await submitPreparedExpiries(
          db,
          tenantId,
          options.checkPlannedPolicies,
          options.paths,
        );
        return (
          await app.inject({
            method: "POST",
            url: path + "/decision",
            headers: { origin },
            cookies: owner,
            payload: {
              decision: "reject",
              revision: proposal.revision,
              comment: "Keep current inventory",
            },
          })
        ).statusCode;
      },
      { timeout: 10000 },
    )
    .toBe(204);
  const scopedId = randomUUID();
  const assign = (role: string) =>
    app.inject({
      method: "PUT",
      url: "/api/access/assignments",
      cookies: owner,
      headers: { origin },
      payload: {
        scope: "zone:" + zone.id,
        principalId: scopedId,
        kind: "user",
        role,
      },
    });
  expect((await assign("admin")).statusCode).toBe(204);
  const scoped = await session(scopedId, false);
  const inbox = async (cookies = scoped) => {
    const response = await app.inject({ url: "/api/me/inbox", cookies });
    expect(response.statusCode, response.body).toBe(200);
    return response.json<{ id: string; kind: string; producer?: string }[]>();
  };
  const row = {
    id: proposal.id,
    kind: "toolEscalated",
    producer: "inventoryAdopt",
  };
  expect((await inbox()).filter((entry) => entry.id === proposal.id)).toEqual([
    row,
  ]);
  const scopedToken = (
    await app.inject({ url: "/api/change-sets", cookies: scoped })
  ).json<{ token: string }>().token;
  expect((await assign("editor")).statusCode).toBe(204);
  expect(await inbox()).not.toContainEqual(row);
  expect(
    (
      await app.inject({
        method: "POST",
        url: path + "/dismiss",
        cookies: scoped,
        headers: { origin },
        payload: { token: scopedToken, reason: "Stale authorization" },
      })
    ).statusCode,
  ).toBe(404);
  const all = async () =>
    (
      await app.inject({ url: "/api/change-sets?all=true", cookies: owner })
    ).json<{ token: string; all: { id: string; current: boolean }[] }>();
  const newDraft = async (token: string) => {
    const response = await app.inject({
      method: "POST",
      url: "/api/change-sets",
      headers: { origin },
      cookies: owner,
      payload: { token },
    });
    expect(response.statusCode, response.body).toBe(204);
    const updated = await all();
    const current = updated.all.find((row) => row.current);
    if (!current) throw new Error("Created draft was not selected");
    return { token: updated.token, id: current.id };
  };
  const landscape = await all();
  expect(landscape.all).toContainEqual(
    expect.objectContaining({
      id: proposal.id,
      state: "rejected",
      takeOver: "managed",
      canDismiss: true,
    }),
  );
  const firstTab = await newDraft(landscape.token);
  const secondTab = await newDraft(firstTab.token);
  expect(secondTab.id).not.toBe(firstTab.id);
  for (const [action, payload] of [
    ["take-over", { token: firstTab.token }],
    ["dismiss", { token: firstTab.token, reason: "Older tab" }],
  ] as const) {
    const stale = await app.inject({
      method: "POST",
      url: path + "/" + action,
      headers: { origin },
      cookies: owner,
      payload,
    });
    expect(stale.statusCode, stale.body).toBe(409);
  }
  const afterStale = await all();
  expect(afterStale.token).toBe(secondTab.token);
  expect(afterStale.all.find((entry) => entry.current)?.id).toBe(secondTab.id);
  expect(afterStale.all).toContainEqual(
    expect.objectContaining({
      id: proposal.id,
      state: "rejected",
      canDismiss: true,
    }),
  );
  const dismiss = await app.inject({
    method: "POST",
    url: path + "/dismiss",
    cookies: owner,
    headers: { origin },
    payload: {
      token: secondTab.token,
      reason: "Retain the currently enforced prefixes",
    },
  });
  expect(dismiss.statusCode, dismiss.body).toBe(204);
  expect((await inbox(owner)).every((entry) => entry.id !== proposal.id)).toBe(
    true,
  );
  await poll(network);
  expect((await proposals()).rows).toEqual([]);
  expect((await all()).all).toContainEqual(
    expect.objectContaining({
      id: proposal.id,
      state: "discarded",
      takeOver: null,
      canDismiss: false,
    }),
  );
  changePrefix(network, "10.0.9.0/24");
  await poll(network);
  const regenerated = (await proposals()).rows;
  expect(regenerated).toHaveLength(1);
  const next = regenerated[0];
  if (!next) throw new Error("Missing regenerated inventory proposal");
  expect(next.id).not.toBe(proposal.id);
  const takeOver = await app.inject({
    method: "POST",
    url: "/api/change-sets/" + next.id + "/take-over",
    headers: { origin },
    cookies: owner,
    payload: { token: (await all()).token },
  });
  expect(takeOver.statusCode, takeOver.body).toBe(204);
  expect((await all()).all.find((entry) => entry.current)?.id).toBe(next.id);
}, 30000);
