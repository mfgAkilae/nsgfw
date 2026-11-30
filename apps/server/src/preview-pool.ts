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
} from "@nsgfw/db";
import { Publication, type PreviewJob } from "./preview-publication.js";

interface Slot {
  worker?: Worker;
  job?: PreviewJob & { ackDeadline?: number };
}
const ackTimeoutMs = 1000;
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
      const job = slot.job;
      if (worker !== slot.worker || !job || job.claim !== claim) return;
      // The worker also acknowledges rejected writes. After a missed renew,
      // only its own successful publication can keep this thread in the pool.
      if (
        job.ackDeadline !== undefined &&
        (performance.now() >= job.ackDeadline ||
          Atomics.load(job.publication, 0) !== Publication.Committed)
      )
        return;
      delete slot.job;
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
        if (active.ackDeadline !== undefined) {
          if (
            performance.now() >= active.ackDeadline ||
            Atomics.load(active.publication, 0) === Publication.Inactive
          )
            await cancel(slot);
        } else if (!(await renewPreview(db, active)) && slot.job === active) {
          // A fenced publication can still be returning from PostgreSQL. Keep
          // the slot occupied until its Ack. A failed finish revokes the wait.
          if (Atomics.load(active.publication, 0) === Publication.Inactive)
            await cancel(slot);
          else active.ackDeadline = performance.now() + ackTimeoutMs;
        }
        continue;
      }
      if (empty) continue;
      const claim = await claimPreview(db);
      if (!claim) {
        empty = true;
        continue;
      }
      const job = {
        ...claim,
        publication: new Int32Array(
          new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
        ),
      };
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
