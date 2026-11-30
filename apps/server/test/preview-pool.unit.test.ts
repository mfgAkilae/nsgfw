/// <reference lib="es2024.promise" />
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { openDatabase, type PreviewClaim } from "@nsgfw/db";
import { Publication, type PreviewJob } from "../src/preview-publication.js";
import {
  defaultPreviewWorkers,
  startPreviewPool,
} from "../src/preview-pool.js";

class Thread extends EventEmitter {
  jobs: PreviewJob[] = [];
  terminate = vi.fn(() => Promise.resolve(0));
  unref() {}
  constructor(
    _url: URL,
    readonly options: { workerData: { tenantId?: string } },
  ) {
    super();
    threads.push(this);
  }
  postMessage(job: PreviewJob) {
    this.jobs.push(job);
  }
  get job() {
    const job = this.jobs.at(-1);
    assert(job);
    return job;
  }
  ack() {
    this.emit("message", this.job.claim);
  }
}
const threads: Thread[] = [];
const claim = vi.fn<() => Promise<PreviewClaim | undefined>>();
const renew = vi.fn<() => Promise<boolean>>();
const release = vi
  .fn<(job: PreviewClaim) => Promise<void>>()
  .mockResolvedValue(undefined);
vi.mock("node:os", async (original) => ({
  ...(await original<typeof import("node:os")>()),
  availableParallelism: () => 1,
}));
vi.mock("node:worker_threads", () => ({
  get Worker() {
    return Thread;
  },
}));
vi.mock("@nsgfw/db", async (original) => ({
  ...(await original<typeof import("@nsgfw/db")>()),
  claimPreview: () => claim(),
  renewPreview: () => renew(),
  releasePreview: (_db: unknown, job: PreviewClaim) => release(job),
  databaseUrlForWorker: () => "",
}));
let stop: ReturnType<typeof startPreviewPool>;
const db = openDatabase("postgresql://localhost/unused");
afterAll(() => db.destroy());
const tick = () => vi.advanceTimersByTimeAsync(100);
beforeEach(async () => {
  vi.useFakeTimers();
  threads.length = 0;
  let id = 0;
  claim.mockReset().mockImplementation(() =>
    Promise.resolve({
      claim: String(++id),
      revision: 1,
      set_id: String(id),
    }),
  );
  renew.mockReset().mockResolvedValue(false);
  release.mockClear();
  stop = startPreviewPool(db);
  await tick();
});
async function restart(options: Parameters<typeof startPreviewPool>[2]) {
  await stop();
  threads.length = 0;
  claim.mockReset().mockResolvedValue(undefined);
  release.mockClear();
  stop = startPreviewPool(db, [], options);
}
afterEach(async () => {
  await stop();
  vi.useRealTimers();
});

it.each([Publication.Pending, Publication.Committed])(
  "bounds an absent Ack in publication state %s",
  async (state) => {
    const first = threads[0];
    assert(first);
    Atomics.store(first.job.publication, 0, state);
    await tick();
    await vi.advanceTimersByTimeAsync(900);
    expect(first.terminate).not.toHaveBeenCalled();
    expect(claim).toHaveBeenCalledTimes(1);
    expect(renew).toHaveBeenCalledTimes(1);
    await tick();
    expect(first.terminate).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledWith(first.job);
    await tick();
    const replacement = threads[1];
    assert(replacement);
    first.ack();
    first.emit("exit", 1);
    replacement.emit("message", first.job.claim);
    renew.mockResolvedValue(true);
    await tick();
    expect(replacement.jobs).toHaveLength(1);
    expect(release).toHaveBeenCalledTimes(1);
  },
);

it("cancels a rejected publication at the next tick after a miss", async () => {
  const first = threads[0];
  assert(first);
  Atomics.store(first.job.publication, 0, Publication.Pending);
  await tick();
  Atomics.store(first.job.publication, 0, Publication.Inactive);
  first.ack();
  await tick();
  expect(first.terminate).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledWith(first.job);
});

it("ignores a premature or mismatched Ack through the retirement deadline", async () => {
  const first = threads[0];
  assert(first);
  Atomics.store(first.job.publication, 0, Publication.Pending);
  await tick();
  first.ack();
  Atomics.store(first.job.publication, 0, Publication.Committed);
  first.emit("message", "a different claim");
  await vi.advanceTimersByTimeAsync(900);
  expect(claim).toHaveBeenCalledTimes(1);
  expect(first.terminate).not.toHaveBeenCalled();
  await tick();
  expect(first.terminate).toHaveBeenCalledOnce();
});

it("rejects even a committed Ack delivered past the deadline before the next heartbeat", async () => {
  const first = threads[0];
  assert(first);
  Atomics.store(first.job.publication, 0, Publication.Committed);
  await tick();
  // The event loop can deliver a message before a delayed interval callback.
  const clock = vi
    .spyOn(performance, "now")
    .mockReturnValue(performance.now() + 1001);
  try {
    first.ack();
    await tick();
    expect(first.terminate).toHaveBeenCalledOnce();
    expect(claim).toHaveBeenCalledTimes(1);
  } finally {
    clock.mockRestore();
  }
});

it("accepts the matching Ack during an asynchronous renew", async () => {
  const pending = Promise.withResolvers<boolean>();
  renew.mockReturnValueOnce(pending.promise);
  await tick();
  const first = threads[0];
  assert(first);
  first.ack();
  pending.resolve(false);
  await tick();
  expect(threads).toEqual([first]);
  expect(first.jobs).toHaveLength(2);
  expect(release).not.toHaveBeenCalled();
});

it("honors shutdown while waiting for a committed Ack", async () => {
  const first = threads[0];
  assert(first);
  Atomics.store(first.job.publication, 0, Publication.Committed);
  await tick();
  await stop();
  expect(first.terminate).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledWith(first.job);
  first.ack();
  first.emit("exit", 0);
  await tick();
  expect(claim).toHaveBeenCalledTimes(1);
  expect(release).toHaveBeenCalledTimes(1);
});

it("derives the default slot count from the CPUs the process may use, up to four", () => {
  expect(threads).toHaveLength(1);
  expect(defaultPreviewWorkers(14)).toBe(4);
  expect(defaultPreviewWorkers(4)).toBe(4);
  expect(defaultPreviewWorkers(3)).toBe(3);
  expect(defaultPreviewWorkers(1)).toBe(1);
  expect(defaultPreviewWorkers(0)).toBe(1);
});

it("starts every configured thread with its tenant before the first claim", async () => {
  await restart({ workers: 3, tenantId: "tenant" });
  expect(threads).toHaveLength(3);
  for (const thread of threads)
    expect(thread.options.workerData.tenantId).toBe("tenant");
  expect(claim).not.toHaveBeenCalled();
  await tick();
  // One empty claim ends the poll for the remaining idle slots.
  expect(claim).toHaveBeenCalledOnce();
  let id = 0;
  claim.mockImplementation(() =>
    Promise.resolve({ claim: String(++id), revision: 1, set_id: String(id) }),
  );
  renew.mockResolvedValue(true);
  await tick();
  expect(threads).toHaveLength(3);
  expect(threads.map((thread) => thread.jobs.length)).toEqual([1, 1, 1]);
  await tick();
  expect(claim).toHaveBeenCalledTimes(4);
});

it("terminates idle and busy threads at shutdown and starts none afterwards", async () => {
  await restart({ workers: 4 });
  claim.mockResolvedValueOnce({ claim: "busy", revision: 1, set_id: "busy" });
  renew.mockResolvedValue(true);
  await tick();
  expect(threads[0]?.jobs).toHaveLength(1);
  await stop();
  expect(threads).toHaveLength(4);
  for (const thread of threads) expect(thread.terminate).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1000);
  expect(threads).toHaveLength(4);
  expect(claim).toHaveBeenCalledTimes(2);
});

it("starts a replacement for a cancelled thread before the next claim", async () => {
  const first = threads[0];
  assert(first);
  claim.mockResolvedValue(undefined);
  await tick();
  expect(first.terminate).toHaveBeenCalledOnce();
  await tick();
  expect(threads).toHaveLength(2);
  expect(threads[1]?.jobs).toHaveLength(0);
});

it("replaces a thread that exited on its own only for the next claim", async () => {
  const first = threads[0];
  assert(first);
  first.ack();
  claim.mockResolvedValue(undefined);
  await tick();
  first.emit("exit", 1);
  await vi.advanceTimersByTimeAsync(1000);
  expect(threads).toHaveLength(1);
  claim.mockResolvedValueOnce({ claim: "next", revision: 1, set_id: "next" });
  await tick();
  expect(threads).toHaveLength(2);
  expect(threads[1]?.jobs.map((job) => job.claim)).toEqual(["next"]);
});
