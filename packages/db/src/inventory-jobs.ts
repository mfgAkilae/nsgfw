import type { PgBoss } from "pg-boss";

export const inventoryQueues = [
  "inventory-due",
  "environment-inventory",
] as const;
export const driftQueues = ["drift-due", "environment-drift"] as const;
export const deploymentQueues = [
  "arm-deployments-recovery-due",
  "environment-arm-deployment-recovery",
] as const;
export interface InventoryJobs {
  due(): Promise<{ id: string; tenant_id: string }[]>;
  observe(tenantId: string, environmentId: string): Promise<void>;
}

const settings = {
  policy: "exclusive",
  retryLimit: 3,
  retryDelay: 30,
  expireInSeconds: 3600,
} as const;
/** A queue whose active job blocks every later send. The worker renews the
 * heartbeat of a running job, so the job of a lost worker, or one whose end
 * PostgreSQL never heard of, is retried within minutes, not after an hour. */
export async function migrateHeartbeatQueue(boss: PgBoss, queue: string) {
  const heartbeat = { heartbeatSeconds: 60 };
  await boss.createQueue(queue, { ...settings, ...heartbeat });
  // createQueue leaves the queue of an earlier release as it is.
  await boss.updateQueue(queue, heartbeat);
}
export async function migrateEnvironmentJobs(
  boss: PgBoss,
  [sweep, read]: readonly [string, string],
) {
  if (sweep === inventoryQueues[0])
    for (const queue of [sweep, read]) await migrateHeartbeatQueue(boss, queue);
  else {
    await boss.createQueue(sweep, { ...settings, expireInSeconds: 60 });
    await boss.createQueue(read, settings);
  }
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
        // An abandoned Deployment or Drift job can remain active for an hour.
        // Each sweep can dispatch a successor after the database lock or lease
        // is released.
        {
          singletonKey:
            sweep === deploymentQueues[0] || sweep === driftQueues[0]
              ? env.id + ":" + String(Math.floor(Date.now() / 60000))
              : env.id,
        },
      );
  });
  await boss.send(sweep);
}
