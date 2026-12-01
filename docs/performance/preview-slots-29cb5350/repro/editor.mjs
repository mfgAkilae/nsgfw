// One Editor of the parallel client: its own thread, like its own browser.
// The PUT and the Preview polls run and parse here, so 20 Editors do not
// share one JavaScript thread for parsing their ~12 MB workspace responses.
// The clock starts at the shared go signal, after the thread has started.
// BENCH_RULE_RESPONSE=minimal asks the Rule PUT for the written rows only
// (Prefer: return=minimal, issue 212) and fails if the API ignores it.
/* global fetch, AbortSignal -- Node 24 provides both as globals. */
import assert from "node:assert/strict";
import { parentPort, workerData } from "node:worker_threads";
import { setTimeout as delay } from "node:timers/promises";
import { performance } from "node:perf_hooks";

const { id, cookie, token, edit, origin, size, go } = workerData;
const ruleResponse = process.env.BENCH_RULE_RESPONSE || "full";
assert(["full", "minimal"].includes(ruleResponse), "BENCH_RULE_RESPONSE");
let putBytes;
async function http(path, body, signal) {
  const res = await fetch(origin + path, {
    method: body ? "PUT" : "GET",
    headers: {
      cookie,
      origin: "https://bench.invalid",
      "content-type": "application/json",
      ...(body && ruleResponse === "minimal" && { prefer: "return=minimal" }),
    },
    body: body && JSON.stringify(body),
    signal,
  });
  if (!res.ok)
    throw Error(
      path + " HTTP " + res.status + " " + (await res.text()).slice(0, 320),
    );
  if (body) {
    putBytes = Number(res.headers.get("content-length"));
    assert.equal(
      res.headers.get("preference-applied") ?? "full",
      ruleResponse === "minimal" ? "return=minimal" : "full",
      "Rule PUT response",
    );
  }
  return res.json();
}
parentPort.postMessage({ ready: true });
Atomics.wait(new Int32Array(go), 0, 0);
const wallStart = Date.now();
const start = performance.now(),
  signal = AbortSignal.timeout(90000);
let pending = 0;
let result;
try {
  const { changeSet } = await http(
    "/api/rules/" + id,
    { token, verb: "create", rule: edit },
    signal,
  );
  const editMs = performance.now() - start;
  assert.equal(changeSet.revision, 1);
  for (;;) {
    const view = await http("/api/change-sets/current/preview", undefined, signal);
    assert.equal(view.setId, changeSet.id);
    assert.equal(view.revision, 1);
    if (view.summary) {
      const ms = performance.now() - start;
      assert(ms <= 90000, "Deadline exceeded");
      assert(view.summary.steps > 0);
      assert.equal(view.summary.status, "ready");
      assert.equal(view.summary.nsgs, size);
      result = {
        id,
        setId: changeSet.id,
        wallStart,
        wallReady: Date.now(),
        ms,
        editMs,
        pending,
        ruleResponse,
        putBytes,
        cookie,
        path: "/api/change-sets/" + changeSet.id + "/previews/1",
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
    timeout: signal.aborted || error.message === "Deadline exceeded",
    pending,
    elapsed: performance.now() - start,
  };
}
parentPort.postMessage(result);
