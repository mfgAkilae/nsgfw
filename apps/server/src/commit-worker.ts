import { parentPort, workerData } from "node:worker_threads";
import { openDatabase, commitVersion } from "@nsgfw/db";
import type { CommitJob } from "./version-routes.js";

const job = workerData as CommitJob;
const db = openDatabase(job.url);
try {
  const result = await commitVersion(db, job.actor, job.settings, job.request);
  parentPort?.postMessage(result);
} finally {
  await db.destroy();
}
