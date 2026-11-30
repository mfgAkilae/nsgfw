import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import { readFileSync } from "node:fs";
import {
  openDatabase,
  createPreviewLoader,
  materializePreview,
} from "@nsgfw/db";
import { translateDraft, versionWriteState } from "@nsgfw/engine";
import { previewPolicyComparison } from "../preview-policy-comparison.js";
const job = readFileSync(process.argv[2], "utf8")
  .split("\n")
  .filter((s) => s.startsWith("{"))
  .map((line) => JSON.parse(line))
  .find((j) => j.wallReady);
const db = openDatabase(process.env.DATABASE_URL);
const deploymentPaths = process.argv[3]
  ? JSON.parse(readFileSync(process.argv[3], "utf8"))
  : [];
const heap = () => {
  globalThis.gc();
  globalThis.gc();
  return process.memoryUsage().heapUsed;
};
try {
  const source = await createPreviewLoader(
    db,
    deploymentPaths,
  )({
    set_id: job.setId,
    revision: 1,
  });
  const draft = materializePreview(source);
  const desired = versionWriteState(translateDraft(draft).snapshot).nsgs;
  const lookup = new Map(draft.deployed.nsgs.map((n) => [n.managedNsgId, n]));
  assert.equal(lookup.size, 20000);
  assert.equal(desired.length, 20000);
  const samples = [];
  function fill(compare) {
    let equal = 0;
    for (const policy of desired)
      if (compare(lookup.get(policy.managedNsgId), policy)) equal++;
    assert.equal(equal, 19999);
  }
  // Keep both reader roots and the compiled draft alive for every reading.
  function create() {
    const factory = previewPolicyComparison();
    fill(factory(source));
    return factory;
  }
  const live = [];
  // Sample on a new turn, after all calls which held temporary functions or
  // iterators have returned. Amplify the per-generation table allocation while
  // keeping all source objects identical; reverse the steps to check release.
  for (const count of [1, 0, 1, 4, 8, 4, 1, 0]) {
    while (live.length < count) live.push(create());
    live.length = count;
    await nextTurn();
    samples.push({ count, heap: heap() });
    if (count) assert.equal(typeof live[0](source), "function");
  }
  const retainedFactory = previewPolicyComparison();
  const keep = retainedFactory(source);
  fill(keep);
  // Rotate only one reader root at a time. Keep the other published/deployed
  // snapshot alive so collection requires both weak levels to behave correctly.
  function rotate(rotateDeployed) {
    const roots = rotateDeployed
      ? {
          resources: Object.freeze([...source.resources]),
          stored: source.stored,
        }
      : {
          resources: source.resources,
          stored: Object.freeze({ ...source.stored }),
        };
    const comparison = retainedFactory(roots);
    fill(comparison);
    return new WeakRef(comparison);
  }
  const old = Array.from({ length: 8 }, (_, i) => rotate(i % 2 === 0));
  let survivors = old.length;
  for (let i = 0; i < 10 && survivors; i++) {
    await nextTurn();
    globalThis.gc();
    globalThis.gc();
    survivors = old.filter((ref) => ref.deref()).length;
  }
  assert.equal(survivors, 0);
  assert.equal(retainedFactory(source), keep);
  console.log(
    JSON.stringify({
      observed: lookup.size,
      desired: desired.length,
      policyPairs: 19999,
      samples,
      rotated: old.length,
      survivors,
    }),
  );
} finally {
  await db.destroy();
}
