import { parentPort, workerData } from "node:worker_threads";
import {
  loadPreview,
  materializePreview,
  finishPreview,
  openDatabase,
  releasePreview,
  renewPreview,
  type PreviewClaim,
} from "@nsgfw/db";
import { computeDraftPreview, type DraftPreview } from "@nsgfw/engine";

const config = workerData as {
  url: string;
  paths: import("@nsgfw/model").ToolPath[];
};
if (!parentPort) throw new Error("Missing Preview worker configuration.");
const db = openDatabase(config.url);
const port = parentPort;
async function compute(job: PreviewClaim) {
  try {
    const input = await loadPreview(db, job, config.paths);
    if (!input || !(await renewPreview(db, job))) return;
    let artifact: DraftPreview;
    let edits: DraftPreview["edits"] = [];
    try {
      const draft = materializePreview(input);
      edits = draft.edits;
      artifact = computeDraftPreview(draft);
    } catch {
      artifact = { status: "blocked", reason: "invalidInputs", edits };
    }
    await finishPreview(db, job, artifact);
  } catch {
    await releasePreview(db, job).catch(() => undefined);
  } finally {
    port.postMessage(job.claim);
  }
}
port.on("message", (job: PreviewClaim) => {
  void compute(job);
});
