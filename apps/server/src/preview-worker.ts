import { parentPort, workerData } from "node:worker_threads";
import {
  createPreviewLoader,
  materializePreview,
  openDatabase,
  releasePreview,
  renewPreview,
} from "@nsgfw/db";
import { finishPreview, type PreviewJob } from "./preview-publication.js";
import { computeDraftPreview, type DraftPreview } from "@nsgfw/engine";
import { previewPolicyComparison } from "./preview-policy-comparison.js";

const config = workerData as {
  url: string;
  paths: import("@nsgfw/model").ToolPath[];
  tenantId?: string;
};
if (!parentPort) throw new Error("Missing Preview worker configuration.");
const db = openDatabase(config.url);
const port = parentPort;
const loadPreview = createPreviewLoader(db, config.paths);
const comparisonFor = previewPolicyComparison();
// An idle worker reloads the head Version's retained inputs before a claim
// needs them and rechecks them while idle, so retention does not lapse.
const keepWarmMs = 20_000;
let warming: Promise<void> | undefined;
let computing = 0;
function warm(tenantId: string) {
  if (warming || computing) return;
  warming = loadPreview
    .warm(tenantId)
    .then(
      () => undefined,
      () => undefined,
    )
    .finally(() => {
      warming = undefined;
    });
}
if (config.tenantId !== undefined) {
  const { tenantId } = config;
  warm(tenantId);
  setInterval(() => {
    warm(tenantId);
  }, keepWarmMs).unref();
}
async function compute(job: PreviewJob) {
  computing++;
  try {
    // Reuse a load already in progress instead of reading the same rows twice.
    await warming;
    const input = await loadPreview(job);
    if (!input || !(await renewPreview(db, job))) return;
    let artifact: DraftPreview;
    let edits: DraftPreview["edits"] = [];
    try {
      const draft = materializePreview(input);
      edits = draft.edits;
      artifact = computeDraftPreview(draft, undefined, comparisonFor(input));
    } catch {
      artifact = { status: "blocked", reason: "invalidInputs", edits };
    }
    await finishPreview(db, job, artifact);
  } catch {
    await releasePreview(db, job).catch(() => undefined);
  } finally {
    computing--;
    port.postMessage(job.claim);
  }
}
port.on("message", (job: PreviewJob) => {
  void compute(job);
});
