import { withDriftRoles } from "./drift-resolution-roles.js";
import { configureAlerts, alertInbox } from "./alert-fixture.js";
import { buildAppServer } from "../src/http.js";
import { armDeploymentJobs } from "../src/arm-deployment.js";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { sql } from "kysely";
import { azureEnvironmentAccess, azureRead, deploymentArm } from "@nsgfw/azure";
import {
  checkRecovery,
  dispatchOverwrites,
  deliverDueAlerts,
  sharedReadBudget,
  openDatabase,
  startInstanceWorker,
  migrateJobQueue,
} from "@nsgfw/db";
import type { DriftReport } from "@nsgfw/model/deployments";
import { recoveryProbe } from "../../../scripts/test-recovery-probe.ts";
import { seedDeploymentView } from "../../../packages/db/test/deployment-view-fixture.js";
import {
  driftFixture,
  seedSecurityLayers,
} from "../../../packages/azure/test/drift-fixture.js";
import type { ZoneSecurityLayers } from "@nsgfw/model";
import { driftJobs } from "../src/drift-worker.js";
import {
  options,
  origin,
  address,
  app,
  db,
  envId,
  restartServer,
  root,
  schema,
  session,
  subscriptionId,
  tenantId,
  zone,
} from "./publication-fixture.js";

const nsg = zone.vnetId.replace(
  "/virtualnetworks/estate",
  "/networksecuritygroups/edge",
);
const subnet = zone.vnetId + "/subnets/edge";
const sibling = nsg + "-sibling";
const pending = nsg + "-pending";
const endpoint = "/api/deployments/drift";
const markers = {
  "nsgfw-version": "1",
  "nsgfw-zone": zone.id,
  "nsgfw-managed-by": "nsgfw",
};
const rules = [
  { name: "allow-test", properties: { priority: 100, access: "Allow" } },
];
const target = {
  kind: "nsg",
  location: "eastus",
  rules,
  tags: markers,
  flushConnection: false,
};

async function setup() {
  // This test replaces the publication fixture's placeholder IDs with ARM IDs.
  await sql`delete from deployed_state where environment_id=${envId}
    and resource_id in (${zone.managedNsgId},${zone.subnetId})`.execute(db);
  for (const [id, managedNsgId, subnetId] of [
    [zone.id, nsg, subnet],
    ["sibling", sibling, subnet + "-sibling"],
    ["pending", pending, subnet + "-pending"],
  ] as const) {
    const value = JSON.stringify({
      ...zone,
      id,
      name: id,
      managedNsgId,
      subnetId,
    });
    await sql`insert into rule_base_value(kind,id,value,first_version) values('zone',${id},${value}::jsonb,0)
      on conflict(kind,id,first_version) do update set value=excluded.value`.execute(
      db,
    );
    for (const [kind, resourceId, state] of [
      ["nsg", managedNsgId, target],
      ["subnet", subnetId, { kind: "subnet", nsgId: managedNsgId }],
    ] as const)
      await sql`insert into deployed_state(environment_id,kind,resource_id,value,arm_state)
        values(${envId},${kind},${resourceId},'{}',${id === "pending" ? null : JSON.stringify(state)}::jsonb)`.execute(
        db,
      );
  }
  const fake = driftFixture(subnet);
  for (const id of [nsg, sibling, pending]) {
    fake.resources.set(id, {
      id,
      location: "eastus",
      tags: { ...markers, owner: "outside" },
      properties: {
        provisioningState: "Succeeded",
        securityRules: structuredClone(rules),
      },
    });
    const subnetId = id.replace(
      "/networksecuritygroups/",
      "/virtualnetworks/estate/subnets/",
    );
    fake.resources.set(subnetId, {
      id: subnetId,
      properties: {
        provisioningState: "Succeeded",
        networkSecurityGroup: { id },
      },
    });
  }
  function jobs(conn = db) {
    const credential = {
      getToken: () =>
        Promise.resolve({
          token: "offline",
          expiresOnTimestamp: Date.now() + 60000,
        }),
    };
    const budget = sharedReadBudget(conn);
    const read = azureRead(credential, budget, fake.transport);
    return driftJobs(
      conn,
      tenantId,
      azureEnvironmentAccess(tenantId, read),
      read,
      deploymentArm(credential, budget, fake.transport),
    );
  }
  function live(id: string) {
    const resource = fake.resources.get(id);
    if (!resource) throw new Error("Missing mock resource " + id);
    return resource;
  }
  return { fake, jobs, live };
}

async function advance(minutes = 6) {
  await sql`update drift_check set polled_through=now()-make_interval(mins=>${minutes})`.execute(
    db,
  );
}

it("refreshes independently scoped Security layers on empty polls and full reconcile", async () => {
  const { fake, jobs, live } = await setup();
  const nicNsg = nsg + "-nic";
  seedSecurityLayers(fake, subnet, nicNsg);
  const actor = randomUUID();
  await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by)
    values(${tenantId},${"zone:" + zone.id},'user',${actor},'viewer','fixture')`.execute(
    db,
  );
  const cookies = await session(actor, false);
  const read = (id = zone.id) =>
    app.inject({
      url: "/api/zones/" + encodeURIComponent(id) + "/rules",
      cookies,
    });
  const layers = async () => {
    const response = await read();
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    return response.json<{ securityLayers: ZoneSecurityLayers }>()
      .securityLayers;
  };
  expect((await layers()).avnm.status).toBe("pending");
  const worker = jobs();
  await worker.observe(tenantId, envId);
  const first = await layers();
  expect(fake.avnmCalls).toEqual([{}, { skipToken: "1" }]);
  expect(first.avnmApplicability.status).toBe("applies");
  expect(first.avnmApplicability.observedAt).toBeTypeOf("string");
  expect(first.avnm).toMatchObject({
    status: "complete",
    facts: [
      {
        name: "always-allow-dns",
        action: "AlwaysAllow",
        direction: "outbound",
      },
      { name: "block-admin-ssh", action: "Deny", direction: "inbound" },
    ],
  });
  expect(first.nic).toMatchObject({
    status: "complete",
    facts: {
      interfaceCount: 2,
      groups: [
        {
          id: nicNsg,
          interfaceIds: [
            nicNsg.replace(
              /\/networksecuritygroups\/[^/]+$/,
              "/networkinterfaces/edge-nic",
            ),
          ],
          rules: [
            { name: "deny-nic-inbound", defaultRule: false },
            { defaultRule: true },
          ],
        },
      ],
    },
  });
  expect((await read("sibling")).statusCode).toBe(404);
  const member = await db
    .deleteFrom("environment_member")
    .where("environment_id", "=", envId)
    .returningAll()
    .executeTakeFirstOrThrow();
  expect((await read()).statusCode).toBe(403);
  const adminView = await app.inject({
    url: "/api/zones/" + encodeURIComponent(zone.id) + "/rules",
    cookies: await session(randomUUID()),
  });
  expect(adminView.statusCode).toBe(200);
  const removed = adminView.json<{ securityLayers: ZoneSecurityLayers }>()
    .securityLayers;
  expect(removed.avnm).toEqual({
    status: "pending",
    observedAt: null,
    attemptedAt: null,
  });
  expect(removed.nic).toEqual(removed.avnm);
  await db.insertInto("environment_member").values(member).execute();
  expect(
    fake.armReads.some((path) =>
      path.endsWith("/edge-nic/ipconfigurations?page=1"),
    ),
  ).toBe(true);
  expect(
    fake.armReads.some((path) =>
      path.includes(
        "/virtualmachinescalesets/pool/virtualmachines/0/networkinterfaces/edge-open-nic",
      ),
    ),
  ).toBe(true);

  // ARM still references the NIC even when ARG returns no rows.
  await advance();
  const previousChanges = fake.batches.length;
  await worker.observe(tenantId, envId);
  expect(fake.batches).toHaveLength(previousChanges + 1);
  const lastSuccess = await layers();
  expect(lastSuccess.nic).toMatchObject({
    status: "complete",
    facts: { interfaceCount: 2 },
  });

  await advance();
  fake.flags.avnm = false;
  await worker.observe(tenantId, envId);
  const polled = await layers();
  expect(polled.avnm).toMatchObject({
    status: "unavailable",
    observedAt: lastSuccess.avnm.observedAt,
  });
  expect(polled.avnm.attemptedAt).toBeTypeOf("string");
  expect(polled.avnm.attemptedAt).not.toBe(first.avnm.attemptedAt);
  expect(polled.avnm).not.toHaveProperty("facts");
  expect(polled.nic).toMatchObject({
    status: "complete",
    facts: { interfaceCount: 2 },
  });
  expect(polled.nic.observedAt).not.toBe(first.nic.observedAt);

  await advance();
  fake.flags.avnm = true;
  fake.flags.nics = false;
  await worker.observe(tenantId, envId);
  const blockedNic = await layers();
  expect(blockedNic.avnm).toMatchObject({
    status: "complete",
    facts: first.avnm.status === "complete" ? first.avnm.facts : [],
  });
  expect(blockedNic.nic).toMatchObject({
    status: "unavailable",
    observedAt: polled.nic.observedAt,
  });
  expect(blockedNic.nic).not.toHaveProperty("facts");
  expect(blockedNic.avnmApplicability.status).toBe("applies");

  await sql`update drift_check set polled_through=now(),reconciled_through=now()-interval '25 hours'`.execute(
    db,
  );
  fake.flags.nics = true;
  fake.adminRules.length = 0;
  live(subnet).properties.ipConfigurations = [];
  const previousPolls = fake.batches.length;
  await worker.observe(tenantId, envId);
  const reconciled = await layers();
  expect(fake.batches).toHaveLength(previousPolls);
  expect(reconciled.avnm).toMatchObject({ status: "complete", facts: [] });
  expect(reconciled.nic).toMatchObject({
    status: "complete",
    facts: { interfaceCount: 0, groups: [] },
  });

  await advance();
  fake.layers.onAvnmRead = async () => {
    await sql`update environment set revision=revision+1 where id=${envId}`.execute(
      db,
    );
  };
  await worker.observe(tenantId, envId);
  expect((await layers()).avnm.status).toBe("pending");
  const stored = await sql<{ count: number }>`select count(*)::int as count
    from security_layer_read s join environment e on e.id=s.environment_id and e.revision=s.environment_revision
    where e.id=${envId}`.execute(db);
  expect(stored.rows[0]?.count).toBe(0);

  await sql`update environment set inventory='unreadable' where id=${envId}`.execute(
    db,
  );
  const calls = fake.avnmCalls.length;
  await worker.observe(tenantId, envId);
  expect(fake.avnmCalls).toHaveLength(calls);
  expect((await layers()).avnm).toMatchObject({
    status: "unavailable",
    observedAt: null,
  });
  await sql`delete from scope_assignment where principal_id=${actor}`.execute(
    db,
  );
  expect((await read()).statusCode).toBe(403);
}, 20000);

it("withholds unverified NIC facts and reports substantiated AVNM subnet exceptions", async () => {
  const { fake, jobs, live } = await setup();
  seedSecurityLayers(fake, subnet, nsg + "-nic");
  const worker = jobs();
  const cookies = await session(randomUUID());
  async function layers() {
    const response = await app.inject({
      url: "/api/zones/" + zone.id + "/rules",
      cookies,
    });
    expect(response.statusCode).toBe(200);
    return response.json<{ securityLayers: ZoneSecurityLayers }>()
      .securityLayers;
  }
  async function refresh() {
    await advance();
    await worker.observe(tenantId, envId);
    return layers();
  }

  // A successful pre-fix observation had only a Resource Graph witness.
  await sql`insert into security_layer_read(environment_id,environment_revision,layer,resource_id,attempted_at,observed_at,complete,facts)
    select id,revision,'nic',${subnet},now(),now(),true,'{"interfaceCount":0,"groups":[]}'::jsonb from environment where id=${envId}`.execute(
    db,
  );
  expect((await layers()).nic).toMatchObject({
    status: "unavailable",
    observedAt: null,
  });
  expect((await layers()).nic).not.toHaveProperty("facts");

  const props = live(subnet).properties;
  const original = props.ipConfigurations;
  expect((await refresh()).nic.status).toBe("complete");
  const collection = nsg.replace(
    /\/networksecuritygroups\/[^/]+$/,
    "/networkinterfaces/edge-nic/ipconfigurations",
  );
  const pages = fake.ipConfigPages.get(collection);
  if (!pages?.[0]) throw new Error("Missing first IP configuration page.");
  fake.ipConfigPages.set(collection, [pages[0], pages[0]]);
  const incompleteNic = await refresh();
  expect(incompleteNic.nic.status).toBe("unavailable");
  expect(incompleteNic.nic).not.toHaveProperty("facts");
  expect(incompleteNic.avnm.status).toBe("complete");
  fake.ipConfigPages.set(collection, pages);

  delete props.ipConfigurations;
  const incompleteSubnet = await refresh();
  expect(incompleteSubnet.nic.status).toBe("unavailable");
  expect(incompleteSubnet.avnmApplicability.status).toBe("unknown");
  props.ipConfigurations = original;
  props.ipConfigurationProfiles = [
    { id: subnet + "/ipconfigurationprofiles/delegated" },
  ];
  const delegated = await refresh();
  expect(delegated.nic.status).toBe("unavailable");
  expect(delegated.avnmApplicability.status).toBe("unknown");
  delete props.ipConfigurationProfiles;

  props.resourceNavigationLinks = [
    { properties: { linkedResourceType: "Microsoft.Network/bastionHosts" } },
  ];
  expect((await refresh()).avnmApplicability.status).toBe("exempt");
  delete props.resourceNavigationLinks;
  const gateway = nsg.replace(
    /\/networksecuritygroups\/[^/]+$/,
    "/applicationgateways/app",
  );
  const gatewayConfig = {
    id: gateway + "/gatewayipconfigurations/ip",
    properties: { subnet: { id: subnet } },
  };
  props.applicationGatewayIPConfigurations = [{ id: gatewayConfig.id }];
  fake.resources.set(gateway, {
    id: gateway,
    properties: {
      provisioningState: "Succeeded",
      networkIsolationEnabled: false,
      gatewayIPConfigurations: [gatewayConfig],
    },
  });
  expect((await refresh()).avnmApplicability.status).toBe("exempt");
  live(gateway).properties.networkIsolationEnabled = true;
  expect((await refresh()).avnmApplicability.status).toBe("applies");
  delete live(gateway).properties.networkIsolationEnabled;
  expect((await refresh()).avnmApplicability.status).toBe("unknown");
  delete props.applicationGatewayIPConfigurations;

  const endpoint = nsg.replace(
    /\/networksecuritygroups\/[^/]+$/,
    "/privateendpoints/pe",
  );
  const peNic = nsg.replace(
    /\/networksecuritygroups\/[^/]+$/,
    "/networkinterfaces/pe-nic",
  );
  props.privateEndpoints = [{ id: endpoint }];
  fake.resources.set(endpoint, {
    id: endpoint,
    properties: {
      provisioningState: "Succeeded",
      subnet: { id: subnet },
      networkInterfaces: [{ id: peNic }],
    },
  });
  fake.resources.set(peNic, {
    id: peNic,
    properties: {
      provisioningState: "Succeeded",
      privateEndpoint: { id: endpoint },
      ipConfigurations: [
        {
          id: peNic + "/ipconfigurations/pe",
          properties: {
            provisioningState: "Succeeded",
            subnet: { id: subnet },
          },
        },
      ],
    },
  });
  const mixed = await refresh();
  expect(mixed.nic).toMatchObject({
    status: "complete",
    facts: { interfaceCount: 3 },
  });
  expect(mixed.avnmApplicability.status).toBe("unknown");
  live(peNic).properties.privateEndpoint = { id: endpoint + "-different" };
  expect((await refresh()).nic.status).toBe("unavailable");
}, 20000);

it("detects only verified checkpoint differences and applies current REST scope on every read", async () => {
  const { fake, jobs, live } = await setup();
  const worker = jobs();
  const actor = randomUUID();
  const admin = await session(randomUUID());
  const grant = async () =>
    sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by)
    values(${tenantId},${"zone:" + zone.id},'user',${actor},'viewer','fixture')`.execute(
      db,
    );
  await grant();
  const cookies = await session(actor, false);
  const report = async (as = cookies) => {
    const response = await app.inject({ url: endpoint, cookies: as });
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    return response.json<DriftReport>();
  };

  expect(await worker.due()).toEqual([{ id: envId, tenant_id: tenantId }]);
  await worker.observe(tenantId, envId);
  expect(fake.batches[0]?.subscriptions).toEqual([subscriptionId]);
  expect(fake.reads).toContain(subnet + "-pending");
  expect(fake.reads).toContain(pending);
  expect((await report()).resources).toEqual([]);
  expect(await worker.due()).toEqual([]);
  await sql`update environment set drift_poll_minutes=10 where id=${envId}`.execute(
    db,
  );
  await advance();
  expect(await worker.due()).toEqual([]);
  await sql`update environment set drift_poll_minutes=5 where id=${envId}`.execute(
    db,
  );

  live(nsg).properties.securityRules = [
    { name: "outside-rule", properties: { priority: 110, access: "Deny" } },
  ];
  delete live(sibling).tags?.["nsgfw-version"];
  live(pending).properties.securityRules = [];
  fake.changes(
    nsg.toUpperCase() + "/securityRules/outside-rule",
    sibling,
    pending,
  );
  await worker.observe(tenantId, envId);
  expect(fake.batches.at(-1)?.options.$skipToken).toBe("2");
  const drifted = (await report()).resources;
  expect(drifted).toEqual([
    expect.objectContaining({
      resourceId: nsg,
      source: "poll",
      zones: [zone.id],
      differences: [
        {
          field: "securityRules/allow-test",
          deployed: JSON.stringify({ access: "allow", priority: 100 }),
          azure: "null",
        },
        {
          field: "securityRules/outside-rule",
          deployed: "null",
          azure: JSON.stringify({ access: "deny", priority: 110 }),
        },
      ],
    }),
  ]);
  expect((await report(admin)).resources).toHaveLength(2);

  fake.changes();
  live(subnet).properties.networkSecurityGroup = { id: sibling };
  live(subnet + "-pending").properties.networkSecurityGroup = {
    id: sibling,
  };
  await advance();
  await worker.observe(tenantId, envId);
  expect((await report()).resources).toContainEqual(
    expect.objectContaining({
      resourceId: subnet,
      differences: [
        {
          field: "networkSecurityGroup",
          deployed: JSON.stringify(nsg),
          azure: JSON.stringify(sibling),
        },
      ],
    }),
  );
  expect(
    (await report(admin)).resources.map((r) => r.resourceId),
  ).not.toContain(subnet + "-pending");

  // A failed Graph read leaves the cursor due but still checks subnet associations.
  fake.flags.graph = false;
  const before = fake.reads.length;
  await advance();
  await worker.observe(tenantId, envId);
  expect(fake.reads.slice(before)).toContain(subnet);
  expect((await report()).unavailable).toHaveLength(1);
  expect(await worker.due()).toHaveLength(1);
  fake.flags.graph = true;

  await sql`delete from scope_assignment where principal_id=${actor}::uuid`.execute(
    db,
  );
  expect((await app.inject({ url: endpoint, cookies })).statusCode).toBe(403);
  await grant();
  const kept = (await report()).resources;
  expect(kept).toContainEqual({
    ...drifted[0],
    checkedAt: expect.any(String) as unknown,
  });
  fake.flags.reader = false;
  await advance();
  const reads = fake.history.length;
  await worker.observe(tenantId, envId);
  expect(fake.history).toHaveLength(reads);
  const unavailable = await report();
  expect(unavailable.unavailable).toEqual([
    { environmentId: envId, environmentName: "Versions" },
  ]);
  expect(unavailable.resources).toEqual(kept);

  await restartServer("app", {});
  const restarted = openDatabase(address.href);
  try {
    const resumed = jobs(restarted);
    expect(await resumed.due()).toHaveLength(1);
    expect((await report()).resources).toHaveLength(2);
    fake.flags.reader = true;
    live(subnet).properties.networkSecurityGroup = { id: nsg };
    live(nsg).properties.securityRules = structuredClone(rules);
    fake.resources.delete(sibling);
    await sql`update drift_check set reconciled_through=now()-interval '25 hours'`.execute(
      db,
    );
    const beforeClear = new Date();
    await resumed.observe(tenantId, envId);
    const confirmations = await sql<{
      resource_id: string;
    }>`select resource_id from deployed_state where environment_id=${envId}
      and confirmed_at>=${beforeClear} order by resource_id`.execute(db);
    expect(confirmations.rows.map((row) => row.resource_id)).toEqual(
      [nsg, subnet].sort(),
    );
    expect(await report()).toEqual({ unavailable: [], resources: [] });
    expect((await report(admin)).resources).toEqual([
      expect.objectContaining({
        resourceId: sibling,
        source: "reconcile",
        differences: [{ field: "resource", deployed: "true", azure: "false" }],
      }),
    ]);
    // A subsequent confirmed checkpoint invalidates older findings on read.
    await sql`update deployed_state set arm_state=jsonb_set(arm_state,'{tags,nsgfw-version}','"2"')
      where environment_id=${envId} and resource_id=${sibling}`.execute(db);
    expect((await report(admin)).resources).toEqual([]);
    expect(await resumed.due()).toEqual([]);
    expect(fake.writes).toEqual([]);
    const audit = await sql<{
      subject: string;
      result: string;
    }>`select subject,result from audit_entry where action='resourceDrift' order by id`.execute(
      db,
    );
    expect(
      audit.rows.filter((row) => row.subject === nsg).map((row) => row.result),
    ).toEqual(["detected", "cleared"]);
    expect(
      audit.rows
        .filter((row) => row.subject === subnet)
        .map((row) => row.result),
    ).toEqual(["detected", "cleared"]);
    expect(
      audit.rows
        .filter((row) => row.subject === sibling)
        .map((row) => row.result),
    ).toEqual(["detected", "detected"]);
  } finally {
    await restarted.destroy();
  }
}, 30_000);

it("sends new Drift once to the alert channel and exposes only affected Zones to current approvers and admins", async () => {
  const { jobs, live, fake } = await setup();
  const worker = jobs(),
    admin = await session(randomUUID()),
    reviewerId = randomUUID();
  await configureAlerts(admin, {
    kind: "webhook",
    format: "teams",
    secretName: "drift-workflow",
  });
  await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by)
    values(${tenantId},${"zone:" + zone.id},'user',${reviewerId},'approver','fixture')`.execute(
    db,
  );
  const reviewer = await session(reviewerId, false);
  await worker.observe(tenantId, envId);
  delete live(nsg).tags?.["nsgfw-version"];
  delete live(sibling).tags?.["nsgfw-version"];
  fake.changes(nsg, sibling);
  await advance();
  await worker.observe(tenantId, envId);
  expect((await alertInbox(reviewer)).map((row) => row.resourceId)).toEqual([
    nsg,
  ]);
  expect((await alertInbox(admin)).map((row) => row.resourceId).sort()).toEqual(
    [nsg, sibling].sort(),
  );
  await advance();
  fake.changes(nsg, sibling);
  await worker.observe(tenantId, envId);
  const posted: string[] = [];
  await deliverDueAlerts(db, tenantId, (channel, msg) => {
    expect(channel).toEqual({
      kind: "webhook",
      format: "teams",
      secretName: "drift-workflow",
    });
    expect(msg.kind).toBe("newDrift");
    posted.push(msg.subject);
    return Promise.resolve();
  });
  expect(posted.sort()).toEqual([nsg, sibling].sort());
  await sql`update scope_assignment set role='editor' where principal_id=${reviewerId}::uuid`.execute(
    db,
  );
  expect(await alertInbox(reviewer)).toEqual([]);
});

it("sends each new Drift detection at one checkpoint and stays quiet on an unchanged poll", async () => {
  const { jobs, live, fake } = await setup();
  const worker = jobs(),
    admin = await session(randomUUID());
  await configureAlerts(admin, {
    kind: "webhook",
    format: "json",
    secretName: "drift-workflow",
  });
  const posted: string[] = [];
  const flush = () =>
    deliverDueAlerts(db, tenantId, (_channel, message) => {
      posted.push(message.kind + " " + message.subject);
      return Promise.resolve();
    });
  const detections = async () =>
    (
      await sql<{
        count: number;
      }>`select count(*)::int as count from audit_entry where action='resourceDrift' and result='detected' and subject=${nsg}`.execute(
        db,
      )
    ).rows[0]?.count;
  await worker.observe(tenantId, envId);
  delete live(nsg).tags?.["nsgfw-version"];
  fake.changes(nsg);
  await advance();
  await worker.observe(tenantId, envId);
  await flush();
  expect(await detections()).toBe(1);
  expect(posted).toEqual(["newDrift " + nsg]);
  live(nsg).properties.securityRules = [
    { name: "outside-rule", properties: { priority: 110, access: "Deny" } },
  ];
  fake.changes(nsg.toUpperCase() + "/securityRules/outside-rule");
  await advance();
  await worker.observe(tenantId, envId);
  await flush();
  expect(await detections()).toBe(2);
  expect(posted).toEqual(["newDrift " + nsg, "newDrift " + nsg]);
  fake.changes(nsg);
  await advance();
  await worker.observe(tenantId, envId);
  await flush();
  expect(await detections()).toBe(2);
  expect(posted).toHaveLength(2);
});

it("reconciles legacy confirmed checkpoints and excludes initial Import and pending targets", async () => {
  const { fake, jobs, live } = await setup();
  await seedDeploymentView(db, tenantId, envId, "pending", zone.vnetId, {
    nsg: pending,
    subnet: subnet + "-pending",
  });
  await sql`update rule_base_value set first_version=1 where kind='zone' and id='pending'`.execute(
    db,
  );
  await sql`update arm_resource_write set status='pending' where resource_id=${subnet + "-pending"}`.execute(
    db,
  );
  const legacy = async (resourceId: string, value: object) =>
    sql`update deployed_state set arm_state=null,value=${JSON.stringify(value)}::jsonb
      where environment_id=${envId} and resource_id=${resourceId}`.execute(db);
  await legacy(nsg, { managedNsgId: nsg, inbound: [], outbound: [] });
  await legacy(subnet, { nsgId: nsg });
  await legacy(sibling, {
    inbound: [],
    outbound: [],
    importBaseline: { kind: "adoptedNsg", rules: [] },
  });
  await legacy(subnet + "-sibling", { nsgId: null, importSource: sibling });
  await legacy(subnet + "-pending", { nsgId: null });
  live(nsg).tags = { owner: "outside" };
  live(subnet).properties.networkSecurityGroup = null;
  const cookies = await session(randomUUID());
  const resources = async () => {
    const response = await app.inject({ url: endpoint, cookies });
    expect(response.statusCode).toBe(200);
    return response.json<DriftReport>().resources;
  };

  const worker = jobs();
  await worker.observe(tenantId, envId);
  const found = await resources();
  expect(found.map((r) => r.resourceId).sort()).toEqual([nsg, subnet].sort());
  expect(found.find((r) => r.resourceId === nsg)?.differences).toEqual([
    {
      field: "securityRules/allow-test",
      deployed: "null",
      azure: JSON.stringify({ access: "allow", priority: 100 }),
    },
  ]);
  expect(found.find((r) => r.resourceId === subnet)?.differences).toEqual([
    {
      field: "networkSecurityGroup",
      deployed: JSON.stringify(nsg),
      azure: "null",
    },
  ]);
  expect(found.every((r) => r.source === "reconcile")).toBe(true);
  expect(fake.reads).toContain(subnet + "-pending");
  expect(fake.reads).toContain(subnet + "-sibling");

  await advance();
  await worker.observe(tenantId, envId);
  expect((await resources()).map((r) => r.resourceId).sort()).toEqual(
    [nsg, subnet].sort(),
  );
  await legacy(subnet, { nsgId: null });
  expect((await resources()).map((r) => r.resourceId)).toEqual([nsg]);
  await advance();
  await worker.observe(tenantId, envId);
  const observed = await sql<{
    resource_id: string;
  }>`select resource_id from resource_drift
    where environment_id=${envId}`.execute(db);
  expect(observed.rows).toEqual([{ resource_id: nsg }]);
  expect(fake.writes).toEqual([]);
}, 30_000);

it("dispatches a read-only poll and reconcile on pg-boss startup during Recovery", async () => {
  const { fake, jobs } = await setup();
  seedSecurityLayers(fake, subnet, nsg + "-nic");
  await sql`update instance_recovery set since=now(), reason='restore drill'`.execute(
    db,
  );
  const queue = schema + "_boss";
  await migrateJobQueue(address.href, queue);
  const stop = await startInstanceWorker(
    address.href,
    { permissions: async () => {}, drift: jobs() },
    queue,
  );
  try {
    await expect
      .poll(async () => (await jobs().due()).length, { timeout: 12_000 })
      .toBe(0);
    expect(fake.batches).toHaveLength(1);
    expect(fake.reads).toContain(subnet);
    expect(fake.avnmCalls.length).toBeGreaterThan(0);
    expect(fake.armReads.some((path) => path.includes("/edge-nic/"))).toBe(
      true,
    );
    expect(fake.writes).toEqual([]);
  } finally {
    await stop();
    await root.schema.dropSchema(queue).cascade().execute();
  }
}, 25_000);

it("admits the scoped editor once and restores the reviewed NSG with its latest external tags", async () => {
  const { fake, jobs, live } = await setup();
  await seedDeploymentView(db, tenantId, envId, zone.id, zone.vnetId, {
    nsg,
    subnet,
  });
  await sql`update arm_deployment set status='deployed',error=null,write_order_recorded=true where environment_id=${envId}`.execute(
    db,
  );
  await sql`update arm_resource_write set status='confirmed',target=${JSON.stringify(target)}::jsonb where environment_id=${envId}`.execute(
    db,
  );
  live(nsg).properties.securityRules = [];
  live(nsg).etag = '"original"';
  await jobs().observe(tenantId, envId);
  const editor = randomUUID(),
    cookies = await session(editor, false);
  await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by) values(${tenantId},${"zone:" + zone.id},'user',${editor},'viewer','test')`.execute(
    db,
  );
  const finding = (
    await app.inject({ url: endpoint, cookies })
  ).json<DriftReport>().resources[0];
  if (!finding) throw Error("Missing Drift finding");
  const send = (checkedAt: string) =>
    app.inject({
      method: "POST",
      url: endpoint + "/overwrite",
      headers: { origin },
      cookies,
      payload: { environmentId: envId, resourceId: nsg, checkedAt },
    });
  expect((await send(finding.checkedAt)).statusCode).toBe(403);
  await sql`update scope_assignment set role='editor' where principal_id=${editor}`.execute(
    db,
  );
  expect((await send(new Date(0).toISOString())).statusCode).toBe(409);
  expect((await send(finding.checkedAt)).statusCode).toBe(202);
  const history = async () => {
    const response = await app.inject({ url: "/api/deployments", cookies });
    expect(response.statusCode, response.body).toBe(200);
    return response
      .json<
        {
          overwriteId?: string;
          actor: string;
          status: string;
          description: string;
        }[]
      >()
      .filter((row) => row.overwriteId);
  };
  expect(await history()).toMatchObject([
    { actor: "Editor " + editor, status: "queued", description: nsg },
  ]);

  expect((await send(finding.checkedAt)).statusCode).toBe(409);
  const credential = {
    getToken: () =>
      Promise.resolve({
        token: "offline",
        expiresOnTimestamp: Date.now() + 60000,
      }),
  };
  const budget = sharedReadBudget(db);
  const azure = azureEnvironmentAccess(
    tenantId,
    azureRead(credential, budget, fake.transport),
  );
  const worker = armDeploymentJobs(
    db,
    tenantId,
    azure,
    deploymentArm(credential, budget, fake.writer),
  );
  live(nsg).tags = { ...markers, team: "latest" };
  fake.control.synchronous = true;
  await worker.deploy(tenantId, envId);
  expect(fake.writes).toEqual([nsg]);
  expect(live(nsg).tags).toEqual({ ...markers, team: "latest" });
  expect(live(nsg).properties.securityRules).toEqual(rules);
  await sql`update arm_resource_write set due_at=now() where environment_id=${envId} and id like 'overwrite/%'`.execute(
    db,
  );
  await worker.deploy(tenantId, envId);
  expect(
    (await app.inject({ url: endpoint, cookies })).json<DriftReport>()
      .resources,
  ).toHaveLength(0);
  const detail = await app.inject({
    url: "/api/deployments/" + envId + "/1",
    cookies,
  });
  const overwrite = detail
    .json<{ writes: { id: string; status: string }[] }>()
    .writes.find((w) => w.id.startsWith("overwrite/"));
  expect(overwrite?.status).toBe("confirmed");
  expect(await history()).toMatchObject([
    { status: "deployed", overwriteId: overwrite?.id },
  ]);
  expect(
    (
      await sql`select id from audit_entry where action='overwriteDrift' and result='queued' and "actorId"=${editor}`.execute(
        db,
      )
    ).rows,
  ).toHaveLength(1);
  const visibleAudit = async () => {
    const response = await app.inject({
      url: "/api/audit-log?q=overwriteDrift",
      cookies,
    });
    expect(response.statusCode).toBe(200);
    return response.json<{ entries: { result: string; subject: string }[] }>()
      .entries;
  };
  expect(await visibleAudit()).toContainEqual(
    expect.objectContaining({ result: "queued", subject: nsg }),
  );
  await sql`update scope_assignment set scope='zone:sibling' where principal_id=${editor}`.execute(
    db,
  );
  expect(await history()).toEqual([]);
  expect((await visibleAudit()).some((row) => row.subject === nsg)).toBe(false);
});

/** Deployed since days, so neither Resource Graph changes nor a recent write
 * make a poll read the NSG again. */
async function settled(status: string) {
  await seedDeploymentView(db, tenantId, envId, zone.id, zone.vnetId, {
    nsg,
    subnet,
  });
  await sql`update arm_deployment set status=${status},error=null,write_order_recorded=true where environment_id=${envId}`.execute(
    db,
  );
  await sql`update arm_resource_write set status='confirmed',confirmed_at=now()-interval '3 days',retry_started_at=now()-interval '3 days',
    target=${JSON.stringify(target)}::jsonb where environment_id=${envId}`.execute(
    db,
  );
}

it("accepts another Overwrite of open NSG Drift after the first one was superseded", async () => {
  const { jobs, live } = await setup();
  await settled("deployed");
  live(nsg).properties.securityRules = [];
  await jobs().observe(tenantId, envId);
  const editor = randomUUID(),
    cookies = await session(editor, false);
  await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by) values(${tenantId},'instance','user',${editor},'editor','test')`.execute(
    db,
  );
  const finding = async () => {
    const item = (await app.inject({ url: endpoint, cookies }))
      .json<DriftReport>()
      .resources.find((r) => r.resourceId === nsg);
    if (!item) throw Error("Missing Drift finding");
    return item;
  };
  const send = async () =>
    (
      await app.inject({
        method: "POST",
        url: endpoint + "/overwrite",
        headers: { origin },
        cookies,
        payload: {
          environmentId: envId,
          resourceId: nsg,
          checkedAt: (await finding()).checkedAt,
        },
      })
    ).statusCode;
  const { detectedAt } = await finding();
  expect(await send()).toBe(202);
  // A Commit queues a newer Deployment before the worker dispatches.
  const {
    rows: [last],
  } = await sql<{
    version: number;
  }>`select max(version) version from arm_deployment where environment_id=${envId}`.execute(
    db,
  );
  if (!last) throw Error("Missing Deployment");
  const next = last.version + 1,
    setId = randomUUID();
  await db.transaction().execute(async (trx) => {
    await sql`insert into change_set(id,tenant_id,owner_id,base_version,revision) values(${setId},${tenantId},${editor},${last.version},1)`.execute(
      trx,
    );
    await sql`insert into rule_base_version values(${next})`.execute(trx);
    await sql`insert into version_commit(number,set_id,revision,edit_token,actor_name,description,ticket,engine_version,tool_path_review)
      values(${next},${setId},1,'fixture','Network editor','Another change','TEST','test',jsonb_build_object('reviewKey', repeat('0',64)))`.execute(
      trx,
    );
    await sql`insert into arm_deployment(environment_id,version,status) values(${envId},${next},'queued') on conflict do nothing`.execute(
      trx,
    );
  });
  await dispatchOverwrites(db, envId, () => Promise.resolve(), false);
  expect(
    (
      await sql`select consumed,(select count(*)::int from arm_resource_write where id like 'overwrite/%') writes from drift_overwrite`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ consumed: true, writes: 0 }]);
  await sql`update arm_deployment set status='deployed' where environment_id=${envId} and version=${next}`.execute(
    db,
  );
  await advance();
  await jobs().observe(tenantId, envId);
  expect(await finding()).toMatchObject({ canResolve: true, detectedAt });
  expect(await send()).toBe(202);
}, 30000);

it("overwrites removed marker tags automatically once the Deployment that held it back has ended", async () => {
  const { jobs, live } = await setup();
  await settled("running");
  await sql`update environment set automatic_overwrite=true where id=${envId}`.execute(
    db,
  );
  live(nsg).tags = { owner: "outside" };
  await jobs().observe(tenantId, envId);
  const queued = async () =>
    (await sql`select resource_id,automatic from drift_overwrite`.execute(db))
      .rows;
  expect(await queued()).toEqual([]);
  await sql`update arm_deployment set status='deployed' where environment_id=${envId}`.execute(
    db,
  );
  await advance();
  await jobs().observe(tenantId, envId);
  expect(await queued()).toEqual([{ resource_id: nsg, automatic: true }]);
}, 30000);

it.each([
  "automatic",
  "recovery",
  "promotion",
  "materialized",
  "recreate",
] as const)(
  "fences %s Overwrite at ARM dispatch under serving roles",
  async (mode) => {
    const { fake, jobs, live } = await setup();
    await seedDeploymentView(db, tenantId, envId, zone.id, zone.vnetId, {
      nsg,
      subnet,
    });
    await sql`update arm_deployment set status='deployed',error=null,write_order_recorded=true where environment_id=${envId}`.execute(
      db,
    );
    await sql`update arm_resource_write set status='confirmed',region='eastus' where environment_id=${envId}`.execute(
      db,
    );
    await sql`update environment set automatic_overwrite=${mode !== "recovery"} where id=${envId}`.execute(
      db,
    );
    const admin = randomUUID();
    let cookies = await session(admin);
    const id = mode !== "recovery" && mode !== "recreate" ? subnet : nsg;
    const resource = live(id);
    resource.location = "eastus";
    resource.etag = '"before"';
    if (mode !== "recovery" && mode !== "recreate")
      resource.properties.networkSecurityGroup = null;
    else if (mode === "recreate") fake.resources.delete(id);
    else resource.properties.securityRules = [];
    fake.control.synchronous = true;
    await withDriftRoles(async (api, worker) => {
      const runtime = await buildAppServer(undefined, { ...options, db: api });
      try {
        await jobs(worker).observe(tenantId, envId);
        const report = await runtime.inject({ url: endpoint, cookies });
        expect(report.statusCode, report.body).toBe(200);
        const finding = report
          .json<DriftReport>()
          .resources.find((r) => r.resourceId === id);
        if (!finding) throw Error("Missing Drift finding");
        const send = (confirmed: boolean, recoverySince?: string) =>
          runtime.inject({
            url: endpoint + "/overwrite",
            method: "POST",
            headers: { origin },
            cookies,
            payload: {
              environmentId: envId,
              resourceId: id,
              checkedAt: finding.checkedAt,
              recoveryConfirmed: confirmed,
              recoverySince,
            },
          });
        const credential = {
          getToken: () =>
            Promise.resolve({
              token: "offline",
              expiresOnTimestamp: Date.now() + 60000,
            }),
        };
        const budget = sharedReadBudget(worker);
        const deployment = armDeploymentJobs(
          worker,
          tenantId,
          azureEnvironmentAccess(
            tenantId,
            azureRead(credential, budget, fake.transport),
          ),
          deploymentArm(credential, budget, fake.writer),
        );
        if (mode === "materialized")
          await dispatchOverwrites(
            worker,
            envId,
            () => Promise.resolve(),
            false,
          );
        await sql`update instance_recovery set since=now(), reason='test'`.execute(
          db,
        );
        if (mode !== "automatic") {
          expect((await send(false)).statusCode).toBe(409);
          const episode = async () => {
            const latest = await runtime.inject({ url: endpoint, cookies });
            expect(latest.statusCode).toBe(200);
            const { recoverySince, resources } = latest.json<DriftReport>();
            expect(
              resources.find((row) => row.resourceId === id)?.checkedAt,
            ).toBe(finding.checkedAt);
            if (!recoverySince) throw Error("Missing Recovery episode");
            return recoverySince;
          };
          let since = await episode();
          if (mode === "recovery") {
            await checkRecovery(db, { ...recoveryProbe, marker: randomUUID() });
            cookies = await session(admin);
            expect((await send(true, since)).statusCode).toBe(409);
            expect((await send(true)).statusCode).toBe(409);
            await deployment.deploy(tenantId, envId);
            expect(fake.writes).toEqual([]);
            const current = await episode();
            expect(current).not.toBe(since);
            since = current;
          }
          if (mode === "materialized") {
            for (const status of ["inflight", "uncertain", "pending"]) {
              await sql`update arm_resource_write set status=${status},attempts=1 where environment_id=${envId} and id like 'overwrite/%'`.execute(
                db,
              );
              expect((await send(true, since)).statusCode).toBe(409);
            }
            await sql`update arm_resource_write set status='pending',attempts=0 where environment_id=${envId} and id like 'overwrite/%'`.execute(
              db,
            );
          }
          const admissions = await Promise.all([
            send(true, since),
            send(true, since),
          ]);
          expect(admissions.map((r) => r.statusCode).sort()).toEqual([
            202, 409,
          ]);
          expect((await send(true, since)).statusCode).toBe(409);
        }
        if (mode === "automatic") {
          await deployment.deploy(tenantId, envId);
          expect(fake.writes).toEqual([]);
          await sql`update instance_recovery set since=null`.execute(db);
        }
        for (const hold of [
          "check_pending=true",
          "identity_pending=true",
          "checked_at=now()-interval '25 hours'",
        ]) {
          await sql.raw("update instance_recovery set " + hold).execute(db);
          expect(await deployment.due()).toEqual([]);
          await deployment.deploy(tenantId, envId);
          expect(fake.writes).toEqual([]);
          await sql`update instance_recovery set check_pending=false,identity_pending=false,checked_at=now()`.execute(
            db,
          );
        }
        expect(await deployment.due()).toContainEqual({
          id: envId,
          tenant_id: tenantId,
        });
        await Promise.all([
          deployment.deploy(tenantId, envId),
          deployment.deploy(tenantId, envId),
        ]);
        expect(fake.writes).toEqual([id]);
        await sql`update arm_resource_write set due_at=now() where environment_id=${envId} and id like 'overwrite/%'`.execute(
          db,
        );
        await deployment.deploy(tenantId, envId);
        expect(
          (
            await sql`select id from arm_resource_write where environment_id=${envId} and id like 'overwrite/%' and status='confirmed'`.execute(
              db,
            )
          ).rows,
        ).toHaveLength(1);
        const history = await runtime.inject({
          url: "/api/deployments",
          cookies,
        });
        expect(history.statusCode, history.body).toBe(200);
        expect(history.json()).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              overwriteId: expect.any(String) as string,
              status: "deployed",
              description: id,
            }),
          ]),
        );
      } finally {
        await runtime.close();
      }
    });
  },
  30000,
);
