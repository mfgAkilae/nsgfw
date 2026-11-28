// Stop between recording a real write intent and recording its response. The
// parent controls the Azure outcome independently of this worker's lifetime.
import { once } from "node:events";
import { workerData, parentPort } from "node:worker_threads";
import { openDatabase, runArmDeployment } from "@nsgfw/db";

const { url, tenant, env } = workerData;
const db = openDatabase(url);
try {
  await runArmDeployment(
    db,
    tenant,
    env,
    async (step, start) => {
      if (step.status === "pending" && (await start()) !== "ready")
        throw new Error("Expected a write permit");
      parentPort.postMessage(step);
      await once(parentPort, "message");
      return { status: "failed", reason: "Stale worker result" };
    },
    () => {
      throw new Error("Unexpected final verification");
    },
    async () => null,
    1200,
  );
} finally {
  await db.destroy();
}
