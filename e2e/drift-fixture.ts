import { randomUUID } from "node:crypto";
import {
  azureEnvironmentAccess,
  azureRead,
  deploymentArm,
} from "../packages/azure/dist/index.js";
import { sharedReadBudget, openDatabase } from "../packages/db/dist/index.js";
import { driftJobs } from "../apps/server/dist/drift-worker.js";
import type { Zone } from "../packages/model/dist/index.js";
import {
  driftFixture,
  seedSecurityLayers,
} from "../packages/azure/test/drift-fixture.ts";

export async function observeBrowserDrift(
  db: ReturnType<typeof openDatabase>,
  tenant: string,
  template: Zone,
  workerUrl?: string,
) {
  const subscription = randomUUID();
  const resourceId = (value: string) =>
    value
      .toLowerCase()
      .replace(/^\/subscriptions\/[^/]+/, "/subscriptions/" + subscription);
  const zone = {
    ...template,
    id: "drift-lab",
    environmentId: randomUUID(),
    name: "Drift lab subnet",
    vnetId: resourceId(template.vnetId),
    subnetId: resourceId(template.subnetId),
    managedNsgId: resourceId(template.managedNsgId),
  };
  await db
    .insertInto("environment")
    .values({
      id: zone.environmentId,
      name: "Drift lab",
      tenant_id: tenant,
      scope: JSON.stringify({
        kind: "subscriptions",
        subscriptionIds: [subscription],
      }),
      deployment_mode: "ARM",
      nsg_pattern: "test",
      resource_group_pattern: "test",
      inventory: "verified",
      checked_at: new Date(),
      next_check_at: new Date(),
    })
    .execute();
  await db
    .insertInto("environment_member")
    .values({
      environment_id: zone.environmentId,
      resource: "/subscriptions/" + subscription,
    })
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
    .execute();
  const id = zone.managedNsgId;
  const subnet = zone.subnetId;
  const fake = driftFixture(subnet);
  seedSecurityLayers(fake, subnet, id + "-nic");
  for (const [detail, facts] of [
    [
      "drift-exempt",
      {
        ipConfigurations: [],
        resourceNavigationLinks: [
          {
            properties: {
              linkedResourceType: "Microsoft.Network/virtualNetworkGateways",
            },
          },
        ],
      },
    ],
    [
      "drift-unknown",
      {
        privateEndpoints: [
          { id: id.replace("/networksecuritygroups/", "/privateendpoints/") },
        ],
      },
    ],
  ] as const) {
    const alternate = {
      ...zone,
      id: detail,
      name: detail,
      subnetId: subnet + "-" + detail,
      managedNsgId: id + "-" + detail,
    };
    await db
      .insertInto("rule_base_value")
      .values({
        kind: "zone",
        id: detail,
        first_version: 0,
        end_version: null,
        value: JSON.stringify(alternate),
      })
      .execute();
    fake.resources.set(alternate.subnetId, {
      id: alternate.subnetId,
      properties: {
        provisioningState: "Succeeded",
        ...facts,
      },
    });
  }
  const target = {
    kind: "nsg",
    location: "eastus",
    tags: { "nsgfw-zone": zone.id },
    rules: [
      { name: "allow-app", properties: { priority: 100, access: "Allow" } },
    ],
    flushConnection: false,
  };
  await db
    .insertInto("deployed_state")
    .values({
      environment_id: zone.environmentId,
      kind: "nsg",
      resource_id: zone.managedNsgId,
      value: "{}",
      arm_state: JSON.stringify(target),
    })
    .execute();
  fake.resources.set(id, {
    id,
    location: "eastus",
    tags: { ...target.tags, owner: "another team" },
    properties: {
      provisioningState: "Succeeded",
      securityRules: [
        { name: "allow-app", properties: { priority: 100, access: "Deny" } },
      ],
    },
  });
  const resource = fake.resources.get(subnet);
  if (!resource) throw new Error("Missing test subnet.");
  resource.properties.networkSecurityGroup = { id: id + "-old" };
  fake.changes(id + "/securityRules/allow-app");
  const credential = {
    getToken: () =>
      Promise.resolve({
        token: "offline",
        expiresOnTimestamp: Date.now() + 60000,
      }),
  };
  const worker = workerUrl ? openDatabase(workerUrl) : db;
  try {
    const budget = sharedReadBudget(worker);
    const read = azureRead(credential, budget, fake.transport);
    const jobs = driftJobs(
      worker,
      tenant,
      azureEnvironmentAccess(tenant, read),
      read,
      deploymentArm(credential, budget, fake.transport),
    );
    await jobs.observe(tenant, zone.environmentId);
  } finally {
    if (workerUrl) await worker.destroy();
  }
}
