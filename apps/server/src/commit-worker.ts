import { parentPort, workerData } from "node:worker_threads";
import { openDatabase, commitVersion } from "@nsgfw/db";
import type { CommitJob } from "./version-routes.js";

const job = workerData as CommitJob;
const db = openDatabase(job.url);
const port = parentPort;
if (!port) throw new Error("Commit requires its API worker port.");
try {
  const result = await commitVersion(
    db,
    job.actor,
    job.settings,
    job.request,
    (resources, context) =>
      new Promise((resolve) => {
        port.once("message", resolve);
        port.postMessage({ resources, context });
      }),
    job.readWriters
      ? (writerTarget) =>
          new Promise((resolve) => {
            port.once("message", resolve);
            port.postMessage({ writerTarget });
          })
      : undefined,
    job.schedule,
    job.emergencyEvidence,
  );
  port.postMessage(result);
} finally {
  await db.destroy();
}
