import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";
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
  leaseLost?: true;
}
export function startPreviewPool(
  db: ReturnType<typeof openDatabase>,
  paths: readonly import("@nsgfw/model").ToolPath[] = [],
) {
  const slots: Slot[] = Array.from(
    { length: Math.min(2, availableParallelism()) },
    () => ({}),
  );
  let closing = false;
  let polling: Promise<void> | undefined;
  async function cancel(slot: Slot) {
    const { worker, job } = slot;
    delete slot.job;
    delete slot.leaseLost;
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
      if (worker === slot.worker && slot.job?.claim === claim) {
        delete slot.job;
        delete slot.leaseLost;
      }
    });
    worker.on("error", () => {
      /* exit releases this claim */
    });
    worker.on("exit", () => {
      if (worker !== slot.worker) return;
      delete slot.worker;
      const job = slot.job;
      delete slot.job;
      delete slot.leaseLost;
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
        if (slot.leaseLost) {
          await cancel(slot);
        } else if (!(await renewPreview(db, active)) && slot.job === active) {
          // A successful finish removes the request before the worker posts its
          // completion. Give that message one tick to arrive before terminating.
          slot.leaseLost = true;
        }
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
