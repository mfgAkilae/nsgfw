import {
  ruleBaseSchema,
  anyAddress,
  anyService,
} from "../packages/model/dist/index.js";
import {
  armSecurityRules,
  createTranslationSnapshot,
} from "../packages/engine/dist/index.js";
import { translationValues } from "../packages/db/dist/version-values.js";
import { randomUUID } from "node:crypto";
import {
  azureEnvironmentAccess,
  azureRead,
  deploymentArm,
} from "../packages/azure/dist/index.js";
import { sharedReadBudget, openDatabase } from "../packages/db/dist/index.js";
import { driftJobs } from "../apps/server/dist/drift-worker.js";
import type { Zone } from "../packages/model/dist/index.js";
import { driftFixture } from "../packages/azure/test/drift-fixture.ts";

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
    prefixes: ["10.67.0.0/24"],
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
  const base = ruleBaseSchema.parse({
    zones: [zone],
    addresses: [],
    services: [],
    serviceGroups: [],
    rules: [
      {
        id: "app-allow",
        name: "Allow application traffic",
        source: [anyAddress.id],
        destination: [zone.id],
        service: [anyService.id],
        enabled: true,
        action: "allow",
        owner: { kind: "group", id: "net" },
        comment: "",
        ticketReference: "",
      },
    ],
  });
  const snapshot = createTranslationSnapshot(base, {
    applicationGatewayV2SubnetIds: [],
    outsideZonePrefixes: [],
    subnets: [{ id: subnet, vnetId: zone.vnetId, prefixes: zone.prefixes }],
  });
  const policy = snapshot.nsgs[0];
  const name = policy?.inbound.find((r) => r.origin.kind === "rule")?.name;
  if (!policy || !name) throw Error("Missing application rule placement");
  await db
    .insertInto("rule_base_value")
    .values({
      kind: "rule",
      id: "app-allow",
      value: JSON.stringify(base.rules[0]),
      first_version: 1,
      end_version: null,
    })
    .execute();
  await db
    .insertInto("version_fact")
    .values(
      translationValues(snapshot).map((v) => ({
        ...v,
        value: JSON.stringify(v.value),
        first_version: 1,
        end_version: null,
      })),
    )
    .execute();
  const target = {
    kind: "nsg",
    location: "eastus",
    tags: { "nsgfw-zone": zone.id },
    rules: armSecurityRules(policy),
    flushConnection: false,
  };
  await db
    .insertInto("deployed_state")
    .values({
      environment_id: zone.environmentId,
      kind: "nsg",
      resource_id: zone.managedNsgId,
      value: JSON.stringify(policy),
      arm_state: JSON.stringify(target),
    })
    .execute();
  fake.resources.set(id, {
    id,
    location: "eastus",
    tags: { ...target.tags, owner: "another team" },
    properties: {
      provisioningState: "Succeeded",
      securityRules: target.rules.map((row) =>
        row.name === name
          ? { ...row, properties: { ...row.properties, access: "Deny" } }
          : row,
      ),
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
