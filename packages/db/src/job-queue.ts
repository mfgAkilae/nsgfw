import { PgBoss } from "pg-boss";

import {
  migrateInventoryJobs,
  startInventoryJobs,
  type InventoryJobs,
} from "./inventory-jobs.js";
const permissionQueue = "environment-permissions";
function queue(connectionString: string, migrate: boolean, schema: string) {
  const boss = new PgBoss({
    connectionString,
    schema,
    migrate,
    createSchema: migrate,
    schedule: !migrate,
    supervise: !migrate,
    reindex: false,
    persistQueueStats: false,
    persistWarnings: false,
    application_name: "nsgfw-permissions",
  });
  boss.on("error", () => {
    console.error("PostgreSQL job queue unavailable.");
  });
  return boss;
}

export async function migrateJobQueue(url: string, schema = "pgboss") {
  const boss = queue(url, true, schema);
  try {
    await boss.start();
    // The 12.40 scheduler still drains this queue during rolling upgrades.
    // The pinned startup patch only looks it up when migrate is disabled.
    await boss.createQueue("__pgboss__send-it");
    await boss.createQueue(permissionQueue, {
      policy: "exclusive",
      retryLimit: 3,
      retryDelay: 30,
      expireInSeconds: 3600,
    });
    await boss.schedule(permissionQueue, "* * * * *");
    await migrateInventoryJobs(boss);
  } finally {
    await boss.stop();
  }
}

export function startPermissionWorker(
  url: string,
  checkDue: () => Promise<void>,
  schema = "pgboss",
) {
  return startInstanceWorker(url, { permissions: checkDue }, schema);
}

export async function startInstanceWorker(
  url: string,
  jobs: { permissions: () => Promise<void>; inventory?: InventoryJobs },
  schema = "pgboss",
) {
  const boss = queue(url, false, schema);
  try {
    await boss.start();
    await boss.work(permissionQueue, async () => {
      await jobs.permissions();
    });
    await boss.send(permissionQueue); // Catch up on startup even after a missed cron tick.
    if (jobs.inventory) await startInventoryJobs(boss, jobs.inventory);
    return () => boss.stop({ graceful: true, timeout: 8000 });
  } catch (error) {
    await boss.stop();
    throw error;
  }
}
