import { armDeploymentJobs } from "../apps/server/dist/arm-deployment.js";
import {
  deploymentArm,
  type EnvironmentAccess,
} from "../packages/azure/dist/index.js";
import {
  sharedReadBudget,
  type openDatabase,
} from "../packages/db/dist/index.js";
import { deploymentFixture } from "../packages/azure/test/deployment-fixture.ts";

export async function startBrowserRecovery(
  db: ReturnType<typeof openDatabase>,
  tenant: string,
  zone: {
    id: string;
    environmentId: string;
    subnetId: string;
    managedNsgId: string;
    vnetId: string;
    prefixes: string[];
  },
  subscription: string,
  access: EnvironmentAccess,
) {
  const oldNsg = zone.managedNsgId + "-old";
  await db
    .insertInto("environment_member")
    .values({
      environment_id: zone.environmentId,
      resource: "/subscriptions/" + subscription,
    })
    .execute();
  const target = { kind: "subnet", nsgId: zone.managedNsgId };
  await db
    .updateTable("deployed_state")
    .set({ arm_state: JSON.stringify({ kind: "subnet", nsgId: oldNsg }) })
    .where("environment_id", "=", zone.environmentId)
    .where("resource_id", "=", zone.subnetId)
    .execute();
  await db
    .$extendTables<{
      arm_resource_write: {
        environment_id: string;
        id: string;
        target: string;
        region: string;
        engine_value: string;
      };
    }>()
    .updateTable("arm_resource_write")
    .set({
      target: JSON.stringify(target),
      // The planner normally persists the Subnet's region for Stage 2 and pacing.
      region: "eastus",
      engine_value: JSON.stringify({
        subnetId: zone.subnetId,
        zoneId: zone.id,
        vnetId: zone.vnetId,
        prefixes: zone.prefixes,
        nsgId: zone.managedNsgId,
      }),
    })
    .where("environment_id", "=", zone.environmentId)
    .where("id", "=", "subnet:app")
    .execute();
  const fixture = deploymentFixture(zone.subnetId);
  const live = fixture.resources.get(zone.subnetId);
  if (!live) throw Error("Missing browser subnet fixture");
  live.properties.networkSecurityGroup = { id: oldNsg };
  fixture.control.visible = true;
  fixture.control.completed = true;
  const credential = {
    getToken: () =>
      Promise.resolve({
        token: "offline",
        expiresOnTimestamp: Date.now() + 60000,
      }),
  };
  const jobs = armDeploymentJobs(
    db,
    tenant,
    access,
    deploymentArm(credential, sharedReadBudget(db), fixture.transport),
  );
  let pending: Promise<void> | undefined;
  const timer = setInterval(() => {
    pending ??= jobs
      .due()
      .then(async (due) => {
        if (due.some((env) => env.id === zone.environmentId))
          await jobs.deploy(tenant, zone.environmentId);
      })
      .finally(() => {
        pending = undefined;
      });
  }, 400);
  return async () => {
    clearInterval(timer);
    await pending;
  };
}
