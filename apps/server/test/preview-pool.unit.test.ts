import {
  claimPreview,
  openDatabase,
  releasePreview,
  renewPreview,
} from "@nsgfw/db";
import { expect, it, vi } from "vitest";
import { startPreviewPool } from "../src/preview-pool.js";

const worker = vi.hoisted(() => ({
  acknowledge: vi.fn<(claim: string) => void>(),
  postMessage: vi.fn(),
  terminate: vi.fn(),
}));

vi.mock("node:os", () => ({ availableParallelism: () => 1 }));
vi.mock("node:worker_threads", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    Worker: class extends EventEmitter {
      constructor() {
        super();
        worker.acknowledge.mockImplementation((claim) => {
          this.emit("message", claim);
        });
      }
      unref() {}
      postMessage = worker.postMessage;
      terminate = worker.terminate;
    },
  };
});
vi.mock("@nsgfw/db", async (load) => ({
  ...(await load<typeof import("@nsgfw/db")>()),
  claimPreview: vi.fn(),
  releasePreview: vi.fn(),
  renewPreview: vi.fn(),
}));

it("keeps the warm worker for a finished claim and cancels an unacknowledged lost lease", async () => {
  const first = { set_id: "first", revision: 1, claim: "a" };
  const next = { set_id: "next", revision: 1, claim: "b" };
  vi.mocked(claimPreview)
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce(next);
  vi.mocked(renewPreview).mockResolvedValue(false);
  vi.useFakeTimers();
  const db = openDatabase("postgresql://localhost/unused");
  const stop = startPreviewPool(db);
  try {
    await vi.advanceTimersByTimeAsync(200);
    expect(renewPreview).toHaveBeenCalledWith(db, first);
    expect(worker.terminate).not.toHaveBeenCalled();
    worker.acknowledge(first.claim);

    await vi.advanceTimersByTimeAsync(100);
    expect(worker.postMessage.mock.calls).toEqual([[first], [next]]);
    expect(worker.terminate).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(100);
    expect(renewPreview).toHaveBeenCalledWith(db, next);
    expect(releasePreview).not.toHaveBeenCalled();
    worker.acknowledge(first.claim);

    await vi.advanceTimersByTimeAsync(100);
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    expect(releasePreview).toHaveBeenCalledExactlyOnceWith(db, next);
  } finally {
    await stop();
    await db.destroy();
    vi.useRealTimers();
  }
});
