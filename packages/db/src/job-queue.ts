import { connectionOptions } from "./connection-options.js";
import { PgBoss } from "pg-boss";

import {
  inventoryQueues,
  driftQueues,
  deploymentQueues,
  migrateEnvironmentJobs,
  startEnvironmentJobs,
  type InventoryJobs,
} from "./inventory-jobs.js";
const permissionQueue = "environment-permissions";
const approvalQueue = "approved-expiries";
const scheduledQueue = "scheduled-commits";
const expiryQueue = "rule-expiry";
const alertsQueue = "instance-alerts";
const hitsQueue = "environment-rule-hits";
const tagQueue = "regional-service-tags";
const recoveryQueue = "instance-recovery-check";
const auditQueue = "audit-verification-due";
function queue(connectionString: string, migrate: boolean, schema: string) {
  const boss = new PgBoss({
    ...connectionOptions(connectionString),
    schema,
    migrate,
    createSchema: migrate,
    schedule: !migrate,
    supervise: !migrate,
    reindex: false,
    persistQueueStats: false,
    persistWarnings: false,
    application_name: "nsgfw-worker",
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
    for (const name of [
      permissionQueue,
      tagQueue,
      auditQueue,
      expiryQueue,
      hitsQueue,
      recoveryQueue,
      approvalQueue,
      scheduledQueue,
      alertsQueue,
    ]) {
      await boss.createQueue(name, {
        policy: "exclusive",
        retryLimit: 3,
        retryDelay: 30,
        expireInSeconds: 3600,
      });
    }
    await boss.schedule(permissionQueue, "* * * * *");
    // Check the durable admin request and UTC daily deadline together.
    await boss.schedule(auditQueue, "* * * * *", {}, { tz: "UTC" });
    await boss.schedule(recoveryQueue, "* * * * *", {}, { tz: "UTC" });
    await boss.schedule(tagQueue, "0 0 * * *", {}, { tz: "UTC" });
    await boss.schedule(hitsQueue, "* * * * *", {}, { tz: "UTC" });
    await boss.schedule(scheduledQueue, "* * * * *");
    await boss.schedule(approvalQueue, "* * * * *");
    await boss.schedule(alertsQueue, "* * * * *");
    await boss.schedule(expiryQueue, "0 0 * * *", {}, { tz: "UTC" });
    await migrateEnvironmentJobs(boss, inventoryQueues);
    await migrateEnvironmentJobs(boss, deploymentQueues);
    await migrateEnvironmentJobs(boss, driftQueues);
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
  jobs: {
    permissions: () => Promise<void>;
    recoveryCheck?: () => Promise<void>;
    auditVerification?: () => Promise<void>;
    scheduledCommits?: () => Promise<void>;
    approvedExpiries?: () => Promise<void>;
    expiry?: () => Promise<void>;
    alerts?: () => Promise<void>;
    ruleHits?: () => Promise<void>;
    serviceTags?: () => Promise<void>;
    inventory?: InventoryJobs;
    drift?: InventoryJobs;
    deployments?: {
      due: InventoryJobs["due"];
      deploy: InventoryJobs["observe"];
    };
  },
  schema = "pgboss",
) {
  const boss = queue(url, false, schema);
  try {
    await boss.start();
    const handlers: [string, () => Promise<void>][] = [
      [permissionQueue, jobs.permissions],
    ];
    if (jobs.ruleHits) handlers.push([hitsQueue, jobs.ruleHits]);
    if (jobs.recoveryCheck) handlers.push([recoveryQueue, jobs.recoveryCheck]);
    if (jobs.scheduledCommits)
      handlers.push([scheduledQueue, jobs.scheduledCommits]);
    if (jobs.approvedExpiries)
      handlers.push([approvalQueue, jobs.approvedExpiries]);
    if (jobs.expiry) handlers.push([expiryQueue, jobs.expiry]);
    if (jobs.alerts) handlers.push([alertsQueue, jobs.alerts]);
    if (jobs.serviceTags) handlers.push([tagQueue, jobs.serviceTags]);
    if (jobs.auditVerification)
      handlers.push([auditQueue, jobs.auditVerification]);
    for (const [name, run] of handlers) {
      await boss.work(name, run);
      await boss.send(name); // Catch up after downtime, including a missed daily tick.
    }
    if (jobs.inventory)
      await startEnvironmentJobs(
        boss,
        inventoryQueues,
        jobs.inventory.due.bind(jobs.inventory),
        jobs.inventory.observe.bind(jobs.inventory),
      );
    if (jobs.drift)
      await startEnvironmentJobs(
        boss,
        driftQueues,
        jobs.drift.due.bind(jobs.drift),
        jobs.drift.observe.bind(jobs.drift),
      );
    if (jobs.deployments)
      await startEnvironmentJobs(
        boss,
        deploymentQueues,
        jobs.deployments.due.bind(jobs.deployments),
        jobs.deployments.deploy.bind(jobs.deployments),
      );
    return () => boss.stop({ graceful: true, timeout: 8000 });
  } catch (error) {
    await boss.stop();
    throw error;
  }
}
