// One Editor of the issue 222 wave: member-editor.mjs of issue 209 with the
// time of each object PUT. It moves the app tier from blue to green and
// polls its Preview. The clock starts at the shared go signal.
/* global fetch, AbortSignal -- Node 24 provides both as globals. */
import assert from "node:assert/strict";
import { parentPort, workerData } from "node:worker_threads";
import { setTimeout as delay } from "node:timers/promises";
import { performance } from "node:perf_hooks";

const { id, cookie, token, origin, objects, go, deadlineMs } = workerData;
async function http(path, body, signal) {
  const res = await fetch(origin + path, {
    method: body ? "PUT" : "GET",
    headers: {
      cookie,
      origin: "https://bench.invalid",
      "content-type": "application/json",
    },
    body: body && JSON.stringify(body),
    signal,
  });
  if (!res.ok)
    throw Error(
      path + " HTTP " + res.status + " " + (await res.text()).slice(0, 320),
    );
  return res.json();
}
parentPort.postMessage({ ready: true });
Atomics.wait(new Int32Array(go), 0, 0);
const wallStart = Date.now();
const start = performance.now(),
  signal = AbortSignal.timeout(deadlineMs + 30000);
let pending = 0;
let result;
const putMs = [];
try {
  let changeSet,
    current = token;
  // Each edit answers with the token for the next one.
  for (const object of objects) {
    const put = performance.now();
    ({ changeSet, token: current } = await http(
      "/api/objects/addresses/" + object.id,
      { token: current, verb: "edit", object },
      signal,
    ));
    putMs.push(performance.now() - put);
  }
  const editMs = performance.now() - start;
  assert.equal(changeSet.revision, objects.length);
  for (;;) {
    const view = await http(
      "/api/change-sets/current/preview",
      undefined,
      signal,
    );
    assert.equal(view.setId, changeSet.id);
    if (view.revision === changeSet.revision && view.summary) {
      const ms = performance.now() - start;
      result = {
        id,
        setId: changeSet.id,
        wallStart,
        wallReady: Date.now(),
        ms,
        editMs,
        putMs,
        pending,
        summary: view.summary,
        path:
          "/api/change-sets/" +
          changeSet.id +
          "/previews/" +
          String(changeSet.revision),
      };
      break;
    }
    pending++;
    await delay(75);
  }
} catch (error) {
  result = {
    id,
    error: error.message,
    putMs,
    timeout: signal.aborted,
    pending,
    elapsed: performance.now() - start,
  };
}
parentPort.postMessage(result);
