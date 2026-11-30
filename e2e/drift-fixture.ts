import { withFixturePublicationLock } from "./fixture-publication.ts";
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
import {
  saveNetworkRead,
  sharedReadBudget,
  openDatabase,
} from "../packages/db/dist/index.js";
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
  environmentId: string,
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
    environmentId,
    name: "Drift lab subnet",
    vnetId: resourceId(template.vnetId),
    subnetId: resourceId(template.subnetId),
    managedNsgId: resourceId(template.managedNsgId),
  };
  await db
    .insertInto("environment_member")
    .values({
      environment_id: zone.environmentId,
      resource: "/subscriptions/" + subscription,
    })
    .execute();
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
      .execute(),
  );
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
    await withFixturePublicationLock(db, (transaction) =>
      transaction
        .insertInto("rule_base_value")
        .values({
          kind: "zone",
          id: detail,
          first_version: 0,
          end_version: null,
          value: JSON.stringify(alternate),
        })
        .execute(),
    );
    fake.resources.set(alternate.subnetId, {
      id: alternate.subnetId,
      properties: {
        provisioningState: "Succeeded",
        ...facts,
      },
    });
  }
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
  await withFixturePublicationLock(db, (transaction) =>
    transaction
      .insertInto("rule_base_value")
      .values({
        kind: "rule",
        id: "app-allow",
        value: JSON.stringify(base.rules[0]),
        first_version: 1,
        end_version: null,
      })
      .execute(),
  );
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
  const { id: owner } = await db
    .selectFrom("nsgfw_instance")
    .select("id")
    .executeTakeFirstOrThrow();
  const target = {
    kind: "nsg",
    location: "eastus",
    tags: { "nsgfw-zone": zone.id, "nsgfw-managed-by": owner },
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
  if (process.argv.includes("--recovery-fixture"))
    await db
      .insertInto("deployed_state")
      .values({
        environment_id: zone.environmentId,
        kind: "subnet",
        resource_id: subnet,
        value: JSON.stringify({
          zoneId: zone.id,
          subnetId: subnet,
          nsgId: null,
        }),
        arm_state: JSON.stringify({ kind: "subnet", nsgId: null }),
      })
      .execute();
  fake.resources.set(id, {
    id,
    etag: '"drift"',
    location: "eastus",
    tags: { ...target.tags, owner: "another team" },
    properties: {
      provisioningState: "Succeeded",
      securityRules: [
        ...(process.argv.includes("--recovery-fixture")
          ? [{ ...target.rules[0], name: "nsgfw-rlost-in-a1b2c3d4" }]
          : []),
        ...target.rules.map((row) =>
          row.name === name
            ? { ...row, properties: { ...row.properties, access: "Deny" } }
            : row,
        ),
      ],
    },
  });
  const resource = fake.resources.get(subnet);
  if (!resource) throw new Error("Missing test subnet.");
  const attached = process.argv.includes("--detached-nsg")
    ? null
    : process.argv.includes("--recovery-fixture")
      ? id + "-old"
      : id;
  resource.properties.networkSecurityGroup = attached ? { id: attached } : null;
  resource.properties.addressPrefix = zone.prefixes[0];
  const live = fake.resources.get(id);
  if (!live) throw Error("Missing fixture NSG");
  live.properties.subnets = attached === id ? [{ id: subnet }] : [];
  await saveNetworkRead(db, environmentId, 1, {
    managedNsgs: [
      {
        owner,
        snapshot: {
          recoveryMarkers: target.tags,
          id,
          name: "app-nsg",
          subnetIds: attached === id ? [subnet] : [],
          nicIds: [],
          rules: (live.properties.securityRules as typeof target.rules).map(
            (r) => ({ ...r, id: id + "/securityRules/" + r.name }),
          ),
        },
      },
    ],
    vnets: [
      {
        id: zone.vnetId,
        name: "Spoke",
        region: "eastus",
        addressSpaces: zone.prefixes,
        peerings: [],
      },
    ],
    subnets: [
      {
        id: subnet,
        vnetId: zone.vnetId,
        name: "app-subnet",
        region: "eastus",
        prefixes: zone.prefixes,
        nsgId: attached,
        privateEndpointNetworkPolicies: "Enabled",
        privateEndpointIps: [],
        reasons: [],
      },
    ],
    networkInterfaces: [],
    privateEndpoints: [],
    privateEndpointSubnetIds: [],
  });
  fake.changes(id + "/securityRules/allow-app");
  const credential = {
    getToken: () =>
      Promise.resolve({
        token: "offline",
        expiresOnTimestamp: Date.now() + 60000,
      }),
  };
  const worker = workerUrl ? openDatabase(workerUrl) : db;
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
  const { armDeploymentJobs } =
    await import("../apps/server/dist/arm-deployment.js");
  const writes = armDeploymentJobs(
    worker,
    tenant,
    azureEnvironmentAccess(tenant, read),
    deploymentArm(credential, budget, fake.writer),
  );
  fake.control.synchronous = true;
  let active: Promise<void> | undefined;
  const timer = setInterval(() => {
    active ??= writes
      .due()
      .then(async (due) => {
        if (due.some((e) => e.id === environmentId))
          await writes.deploy(tenant, environmentId);
      })
      .finally(() => {
        active = undefined;
      });
  }, 400);
  return {
    observe: (subscriptions: string[]) =>
      subscriptions.includes(subscription)
        ? [fake.resources.get(id)].filter(
            (r): r is NonNullable<typeof r> => !!r,
          )
        : [],
    stop: async () => {
      clearInterval(timer);
      await active;
      if (workerUrl) await worker.destroy();
    },
  };
}
