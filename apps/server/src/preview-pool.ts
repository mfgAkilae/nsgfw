import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";
import {
  defaultPreviewWorkerSlots,
  type PreviewWorkerSlots,
} from "./config.js";
import {
  claimPreview,
  databaseUrlForWorker,
  releasePreview,
  renewPreview,
  type openDatabase,
  type PreviewClaim,
} from "@nsgfw/db";

interface Slot {
  worker?: Worker;
  job?: PreviewClaim;
}
export function startPreviewPool(
  db: ReturnType<typeof openDatabase>,
  paths: readonly import("@nsgfw/model").ToolPath[] = [],
  slotLimit: PreviewWorkerSlots = defaultPreviewWorkerSlots,
) {
  const slots: Slot[] = Array.from(
    { length: Math.min(slotLimit, availableParallelism()) },
    () => ({}),
  );
  let closing = false;
  let polling: Promise<void> | undefined;
  async function cancel(slot: Slot) {
    const { worker, job } = slot;
    delete slot.job;
    delete slot.worker;
    if (worker) await worker.terminate();
    if (job) await releasePreview(db, job);
  }
  function workerFor(slot: Slot) {
    if (slot.worker) return slot.worker;
    const worker = new Worker(
      new URL("../dist/preview-worker.js", import.meta.url),
      { execArgv: [], workerData: { url: databaseUrlForWorker(db), paths } },
    );
    worker.unref();
    slot.worker = worker;
    worker.on("message", (claim: string) => {
      if (worker === slot.worker && slot.job?.claim === claim) delete slot.job;
    });
    worker.on("error", () => {
      /* exit releases this claim */
    });
    worker.on("exit", () => {
      if (worker !== slot.worker) return;
      delete slot.worker;
      const job = slot.job;
      delete slot.job;
      if (job) void releasePreview(db, job).catch(() => undefined);
    });
    return worker;
  }
  async function tick() {
    let empty = false;
    for (const slot of slots) {
      if (closing) return;
      if (slot.job) {
        const active = slot.job;
        if (!(await renewPreview(db, active)) && slot.job === active)
          await cancel(slot);
        continue;
      }
      if (empty) continue;
      const job = await claimPreview(db);
      if (!job) {
        empty = true;
        continue;
      }
      slot.job = job;
      try {
        workerFor(slot).postMessage(job);
      } catch (e) {
        await cancel(slot);
        throw e;
      }
    }
  }
  const timer = setInterval(() => {
    if (!polling)
      polling = tick()
        .catch(() => undefined)
        .finally(() => {
          polling = undefined;
        });
  }, 100).unref();
  return async () => {
    closing = true;
    clearInterval(timer);
    await polling;
    await Promise.all(
      slots.map(async (s) => {
        await cancel(s).catch(() => undefined);
      }),
    );
  };
}
