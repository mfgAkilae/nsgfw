import { once } from "node:events";
import { workerData, parentPort } from "node:worker_threads";
import { openDatabase, deliverDueAlerts } from "@nsgfw/db";

const db = openDatabase(workerData.url);
try {
  await deliverDueAlerts(db, workerData.tenant, async (_channel, event) => {
    parentPort.postMessage(event.id);
    await once(parentPort, "message");
  });
} finally {
  await db.destroy();
}
