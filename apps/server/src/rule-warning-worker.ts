import { parentPort, workerData } from "node:worker_threads";
import { openDatabase, ruleWorkspace } from "@nsgfw/db";

export interface WarningJob {
  url: string;
  author: Parameters<typeof ruleWorkspace>[1];
  read: Extract<Parameters<typeof ruleWorkspace>[2], { verb: "warnings" }>;
}
const job = workerData as WarningJob;
const db = openDatabase(job.url);
try {
  const result = await ruleWorkspace(db, job.author, job.read);
  parentPort?.postMessage(result);
} finally {
  await db.destroy();
}
