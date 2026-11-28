import type { PgBoss } from "pg-boss";

const sweep = "inventory-due";
const read = "environment-inventory";
export interface InventoryJobs {
  due(): Promise<{ id: string; tenant_id: string }[]>;
  observe(tenantId: string, environmentId: string): Promise<void>;
}

export async function migrateInventoryJobs(boss: PgBoss) {
  for (const queue of [sweep, read])
    await boss.createQueue(queue, {
      policy: "exclusive",
      retryLimit: 3,
      retryDelay: 30,
      expireInSeconds: 3600,
    });
  await boss.schedule(sweep, "* * * * *");
}
export async function startInventoryJobs(boss: PgBoss, jobs: InventoryJobs) {
  await boss.work<{ tenantId: string; environmentId: string }>(
    read,
    async ([job]) => {
      if (job) await jobs.observe(job.data.tenantId, job.data.environmentId);
    },
  );
  await boss.work(sweep, async () => {
    for (const env of await jobs.due())
      await boss.send(
        read,
        { tenantId: env.tenant_id, environmentId: env.id },
        { singletonKey: env.id },
      );
  });
  await boss.send(sweep);
}
