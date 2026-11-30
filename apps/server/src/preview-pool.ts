import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";
import {
  claimPreview,
  databaseUrlForWorker,
  releasePreview,
  renewPreview,
  type openDatabase,
} from "@nsgfw/db";
import {
  previewJob,
  Publication,
  type PreviewJob,
} from "./preview-publication.js";

interface Slot {
  worker?: Worker;
  job?: PreviewJob & { ackDeadline?: number };
  /** Its last thread exited on its own. Replace it at the next claim only. */
  crashed?: boolean;
}
export interface PreviewPoolOptions {
  /** Worker threads, each with its own retained Preview inputs. */
  workers?: number;
  /** Tenant whose head Version an idle worker keeps loaded. */
  tenantId?: string;
}
/** Most slots a process starts without NSGFW_PREVIEW_WORKERS. Each warm slot
 * retains about 350 MiB, and on a 4-vCPU replica more slots took CPU from
 * the API thread (docs/performance/preview-slots-29cb5350). */
export const defaultPreviewWorkerLimit = 4;
/** One slot per CPU the process may use, which Node bounds by the cgroup
 * CPU quota of the container, up to defaultPreviewWorkerLimit. */
export function defaultPreviewWorkers(cpus = availableParallelism()) {
  return Math.max(1, Math.min(cpus, defaultPreviewWorkerLimit));
}
const ackTimeoutMs = 1000;
export function startPreviewPool(
  db: ReturnType<typeof openDatabase>,
  paths: readonly import("@nsgfw/model").ToolPath[] = [],
  options: PreviewPoolOptions = {},
) {
  const slots: Slot[] = Array.from(
    { length: options.workers ?? defaultPreviewWorkers() },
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
      {
        execArgv: [],
        workerData: {
          url: databaseUrlForWorker(db),
          paths,
          ...(options.tenantId !== undefined && { tenantId: options.tenantId }),
        },
      },
    );
    worker.unref();
    slot.worker = worker;
    delete slot.crashed;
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
      slot.crashed = true;
      const job = slot.job;
      delete slot.job;
      if (job) void releasePreview(db, job).catch(() => undefined);
    });
    return worker;
  }
  // Start idle threads ahead of their first claim so each one loads its
  // retained inputs while no Editor waits. A crashed thread is not respawned
  // here, which keeps a failing thread from restarting on every poll.
  function prestart() {
    for (const slot of slots)
      if (!closing && !slot.job && !slot.worker && !slot.crashed)
        workerFor(slot);
  }
  async function tick() {
    let empty = false;
    prestart();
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
      const job = previewJob(claim);
      slot.job = job;
      try {
        workerFor(slot).postMessage(job);
      } catch (e) {
        await cancel(slot);
        throw e;
      }
    }
  }
  try {
    prestart();
  } catch {
    // The first poll retries, and a failed claim releases as before.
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
