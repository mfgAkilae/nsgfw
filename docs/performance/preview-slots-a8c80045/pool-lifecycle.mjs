import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { registerHooks } from "node:module";
import { setTimeout as delay } from "node:timers/promises";

// Keep the real tick, cancel and close paths. Hold mock Worker deliveries open
// so closure can be exercised with every configured slot occupied.
let cpu, db, workers;
class PausedWorker extends EventEmitter {
  constructor() {
    super();
    workers.push(this);
  }
  unref() {}
  postMessage(job) {
    this.job = job;
  }
  async terminate() {
    this.emit("exit", 0);
    this.closed = true;
  }
}
globalThis.fixture = {
  Worker: PausedWorker,
  availableParallelism: () => cpu,
  claimPreview: async () => db.pending.shift(),
  renewPreview: async (_db, job) => {
    db.renewed.add(job.claim);
    return !db.stale.has(job.claim);
  },
  releasePreview: async (_db, job) => {
    db.releases.push(job.claim);
  },
  databaseUrlForWorker: () => "postgresql://localhost/unused",
};
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith("/dist/preview-pool.js")) {
      const names = {
        "node:os": ["availableParallelism"],
        "node:worker_threads": ["Worker"],
        "@nsgfw/db": [
          "claimPreview",
          "renewPreview",
          "releasePreview",
          "databaseUrlForWorker",
        ],
      }[specifier];
      if (names)
        return {
          url:
            "data:text/javascript," +
            encodeURIComponent(
              "export const {" + names.join(",") + "}=globalThis.fixture;",
            ),
          shortCircuit: true,
        };
    }
    return next(specifier, context);
  },
});
const { startPreviewPool } =
  await import("../../../apps/server/dist/preview-pool.js");
async function wait(check) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await delay(20);
  }
  assert.fail("missing expected pool event");
}
for (const [slots, cores, target] of [
  [undefined, 6, 2],
  [5, 1, 1],
  [5, 6, 5],
]) {
  cpu = cores;
  workers = [];
  db = {
    pending: Array.from({ length: 12 }, (_, i) => ({
      claim: "c" + i,
      set_id: "s" + i,
      revision: 1,
    })),
    releases: [],
    renewed: new Set(),
    stale: new Set(),
  };
  const stop = startPreviewPool({}, [], slots);
  await wait(() => db.renewed.size === target);
  assert.equal(workers.length, target);
  const stale = workers[0].job.claim;
  db.stale.add(stale);
  await wait(
    () => workers.length === target + 1 && db.releases.includes(stale),
  );
  const stillActive = workers.filter((w) => !w.closed).map((w) => w.job.claim);
  assert.equal(stillActive.length, target);
  await stop();
  assert(workers.every((w) => w.closed));
  assert.deepEqual(db.releases.sort(), [stale, ...stillActive].sort());
  const pending = db.pending.length;
  await delay(120);
  assert.equal(db.pending.length, pending);
  console.log(
    JSON.stringify({
      slots: slots ?? "default",
      cores,
      target,
      superseded: stale,
      shutdownReleased: stillActive.length,
    }),
  );
}
