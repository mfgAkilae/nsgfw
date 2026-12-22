import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import {
  migrateJobQueue,
  openDatabase,
  startInstanceWorker,
} from "../src/index.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL required for the job queue tests.");

it("runs a job of a killed worker again within minutes under the runtime Role, also on queues of an earlier release", async ({
  onTestFinished,
}) => {
  const suffix = randomUUID().replaceAll("-", ""),
    jobs = "jobs_" + suffix,
    role = "job_worker_" + suffix;
  const owner = openDatabase(url, "migrate");
  onTestFinished(async () => {
    await owner.schema.dropSchema(jobs).ifExists().cascade().execute();
    await sql`drop role if exists ${sql.id(role)}`.execute(owner);
    await owner.destroy();
  });
  await migrateJobQueue(url, jobs);
  const queues = async () =>
    Object.fromEntries(
      (
        await sql<{
          name: string;
          beat: number | null;
        }>`select name,heartbeat_seconds beat from ${sql.table(jobs + ".queue")}`.execute(
          owner,
        )
      ).rows.map((q) => [q.name, q.beat]),
    );
  const fresh = await queues();
  // An earlier release created the queues without a heartbeat.
  await sql`update ${sql.table(jobs + ".queue")} set heartbeat_seconds=null`.execute(
    owner,
  );
  await migrateJobQueue(url, jobs);
  expect(await queues()).toEqual(fresh);
  // One active job blocks every send to these queues.
  for (const name of [
    "environment-permissions",
    "regional-service-tags",
    "audit-verification-due",
    "rule-expiry",
    "environment-rule-hits",
    "instance-recovery-check",
    "approved-expiries",
    "scheduled-commits",
    "instance-alerts",
    "inventory-due",
    "environment-inventory",
  ])
    expect(fresh, name).toHaveProperty(name, 60);

  await sql`create role ${sql.id(role)}`.execute(owner);
  await sql`grant ${sql.id(role)} to current_user`.execute(owner);
  const grants = await readFile(
    new URL("../../../scripts/grant-pgboss-runtime.sql", import.meta.url),
    "utf8",
  );
  await sql
    .raw(
      grants
        .replace(/^\\set .*$/m, "")
        .replaceAll("pgboss", jobs)
        .replaceAll(':"runtime_role"', role),
    )
    .execute(owner);
  const runtime = new URL(url);
  runtime.searchParams.set("options", "-c role=" + role);

  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import { startInstanceWorker } from ${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)};
      await startInstanceWorker(process.env.DATABASE_URL, {
        permissions: async () => {},
        scheduledCommits: () => { console.log("active"); return new Promise(() => {}); },
      }, ${JSON.stringify(jobs)});`,
    ],
    {
      env: { ...process.env, DATABASE_URL: runtime.href },
      stdio: ["ignore", "pipe", "inherit"],
      windowsHide: true,
    },
  );
  const exited = once(child, "exit");
  await Promise.race([
    once(child.stdout, "data"),
    exited.then(() => {
      throw new Error("The first worker ended early.");
    }),
  ]);
  child.kill("SIGKILL");
  await exited;

  const scheduledCommits = vi.fn(() => Promise.resolve());
  let release = () => {};
  const alerts = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const stop = await startInstanceWorker(
    runtime.href,
    { permissions: () => Promise.resolve(), scheduledCommits, alerts },
    jobs,
  );
  try {
    await vi.waitFor(
      () => {
        expect(scheduledCommits).toHaveBeenCalled();
      },
      { timeout: 200000, interval: 500 },
    );
    expect(
      (
        await sql`select state,retry_count from ${sql.table(jobs + ".job")} where name='scheduled-commits' and retry_count>0`.execute(
          owner,
        )
      ).rows,
    ).toHaveLength(1);
    // A handler that outlives the heartbeat keeps its job.
    expect(alerts).toHaveBeenCalledOnce();
    expect(
      (
        await sql`select state,retry_count,started_on<now()-interval '60 seconds' long,heartbeat_on>now()-interval '45 seconds' fresh
          from ${sql.table(jobs + ".job")} where name='instance-alerts'`.execute(
          owner,
        )
      ).rows,
    ).toEqual([{ state: "active", retry_count: 0, long: true, fresh: true }]);
  } finally {
    release();
    await stop();
  }
}, 260000);
