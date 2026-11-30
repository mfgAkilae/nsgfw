import { parentPort, workerData } from "node:worker_threads";
import {
  createPreviewLoader,
  materializePreview,
  finishPreview,
  openDatabase,
  releasePreview,
  renewPreview,
  type PreviewClaim,
} from "@nsgfw/db";
import {
  compareRetainedPolicyRules,
  computeDraftPreview,
  type ComparePolicyRules,
  type DraftPreview,
} from "@nsgfw/engine";

const config = workerData as {
  url: string;
  paths: import("@nsgfw/model").ToolPath[];
};
if (!parentPort) throw new Error("Missing Preview worker configuration.");
const db = openDatabase(config.url);
const port = parentPort;
const loadPreview = createPreviewLoader(db, config.paths);
type Source = NonNullable<Awaited<ReturnType<typeof loadPreview>>>;
const comparisons = new WeakMap<
  Source["resources"],
  WeakMap<NonNullable<Source["stored"]>, ComparePolicyRules>
>();

function policyComparison({ resources, stored }: Source) {
  // Only the snapshot readers deep-freeze their retained output. A miss or
  // changed snapshot keeps the ordinary comparisons, including observed drift.
  if (!stored || !Object.isFrozen(stored) || !Object.isFrozen(resources))
    return;
  let versions = comparisons.get(resources);
  if (!versions) {
    versions = new WeakMap();
    comparisons.set(resources, versions);
  }
  let compare = versions.get(stored);
  if (!compare) {
    compare = compareRetainedPolicyRules(
      resources.flatMap((row) => (row.kind === "nsg" ? [row.value] : [])),
      stored.nsgs,
    );
    versions.set(stored, compare);
  }
  return compare;
}

async function compute(job: PreviewClaim) {
  try {
    const input = await loadPreview(job);
    if (!input || !(await renewPreview(db, job))) return;
    let artifact: DraftPreview;
    let edits: DraftPreview["edits"] = [];
    try {
      const draft = materializePreview(input);
      edits = draft.edits;
      artifact = computeDraftPreview(draft, undefined, policyComparison(input));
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
