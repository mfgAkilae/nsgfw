import type { PgBoss } from "pg-boss";

export const inventoryQueues = [
  "inventory-due",
  "environment-inventory",
] as const;
export const deploymentQueues = [
  "arm-deployments-due",
  "environment-arm-deployment",
] as const;
export interface InventoryJobs {
  due(): Promise<{ id: string; tenant_id: string }[]>;
  observe(tenantId: string, environmentId: string): Promise<void>;
}

export async function migrateEnvironmentJobs(
  boss: PgBoss,
  [sweep, read]: readonly [string, string],
) {
  for (const queue of [sweep, read])
    await boss.createQueue(queue, {
      policy: "exclusive",
      retryLimit: 3,
      retryDelay: 30,
      expireInSeconds: 3600,
    });
  await boss.schedule(sweep, "* * * * *");
}
export async function startEnvironmentJobs(
  boss: PgBoss,
  [sweep, read]: readonly [string, string],
  due: InventoryJobs["due"],
  run: InventoryJobs["observe"],
) {
  await boss.work<{ tenantId: string; environmentId: string }>(
    read,
    async ([job]) => {
      if (job) await run(job.data.tenantId, job.data.environmentId);
    },
  );
  await boss.work(sweep, async () => {
    for (const env of await due())
      await boss.send(
        read,
        { tenantId: env.tenant_id, environmentId: env.id },
        { singletonKey: env.id },
      );
  });
  await boss.send(sweep);
}
