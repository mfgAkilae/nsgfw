// Issue 209 wave: EDITORS Editors each move NICS network interfaces from
// asg-blue to asg-green in their own Change set, in parallel threads.
// Usage: node member-client.mjs NICS [EDITORS]; DATABASE_URL holds a
// database that member-setup.mjs seeded with the same NICS. The burst waits
// BENCH_IDLE_MS (default 15 s) after the sessions exist, so the Preview
// threads have loaded the head Version, as in the settled #128 waves.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { openDatabase } from "@nsgfw/db";
import { session } from "./estate.mjs";
import { memberObjects } from "./member-estate.mjs";

const { fetch, URL } = globalThis;
const nics = Number(process.argv[2]);
const editors = Number(process.argv[3] ?? 20);
const deadlineMs = Number(process.env.BENCH_DEADLINE_MS ?? 90000);
assert(nics > 0 && editors > 0);
const db = openDatabase(process.env.DATABASE_URL, "migrate");
const child = fork(new URL("./api.mjs", import.meta.url), [], {
  env: process.env,
});
const exit = once(child, "exit").then(() => {
  throw Error("API exited during startup");
});
try {
  const [origin] = await Promise.race([once(child, "message"), exit]);
  const { blue, green } = memberObjects(nics, true);
  // The client sends workloads as identifiers, as the web console does.
  const objects = [blue, green].map((o) => ({
    ...o,
    workloads: o.workloads.map((w) => w.id),
  }));
  const clients = [];
  for (let i = 0; i < editors; i++) {
    const id = `m-${nics}-${i}`;
    const { cookie } = await session(db, id);
    const res = await fetch(origin + "/api/rule-base", {
      headers: { cookie, origin: "https://bench.invalid" },
    });
    assert(res.ok, "rule-base HTTP " + res.status);
    clients.push({ id, cookie, token: (await res.json()).token });
  }
  const go = new SharedArrayBuffer(4);
  const threads = clients.map((c) => {
    const w = new Worker(new URL("./member-editor.mjs", import.meta.url), {
      workerData: { ...c, origin, objects, go, deadlineMs },
    });
    const ready = once(w, "message");
    const done = ready.then(() => once(w, "message")).then(([r]) => r);
    return { w, ready, done };
  });
  await Promise.all(threads.map((t) => t.ready));
  await delay(Number(process.env.BENCH_IDLE_MS ?? 15000));
  console.log(JSON.stringify({ phase: "editors ready", editors, nics }));
  const wave = performance.now();
  Atomics.store(new Int32Array(go), 0, 1);
  Atomics.notify(new Int32Array(go), 0);
  const results = await Promise.all(threads.map((t) => t.done));
  await Promise.all(threads.map((t) => t.w.terminate()));
  const waveMs = performance.now() - wave;
  // Artifact reads happen after the wave stopped measuring.
  for (const r of results) {
    console.log(JSON.stringify({ phase: "sample", ...r }));
    if (!r.path) continue;
    const c = clients.find((x) => x.id === r.id);
    const res = await fetch(origin + r.path, {
      headers: { cookie: c.cookie, origin: "https://bench.invalid" },
    });
    const text = await res.text();
    const { artifact } = JSON.parse(text);
    r.status = artifact?.status;
    r.artifactBytes = text.length;
    r.edges = artifact?.plan?.edges?.length;
    r.barriers = artifact?.plan?.barriers?.length ?? 0;
    // Edges and barriers by the kinds of writes they join (issue 230).
    const kind = (id) => id.slice(0, id.indexOf(":"));
    const shape = {};
    for (const e of artifact?.plan?.edges ?? []) {
      const k = kind(e.before) + ">" + kind(e.after) + " " + e.wait;
      shape[k] = (shape[k] ?? 0) + 1;
    }
    for (const x of artifact?.plan?.barriers ?? []) {
      const k = `barrier ${kind(x.before[0])}×${x.before.length}>${kind(x.after[0])}×${x.after.length} ${x.wait}`;
      shape[k] = (shape[k] ?? 0) + 1;
    }
    r.shape = shape;
    // Bytes of the artifact's parts, and of its plan's (issue 230).
    const parts = (o) =>
      Object.fromEntries(
        Object.entries(o ?? {}).map(([k, v]) => [k, JSON.stringify(v).length]),
      );
    r.artifactParts = parts(artifact);
    r.planParts = parts(artifact?.plan);
    r.nsgWrites = artifact?.plan?.writes?.filter(
      (w) => w.kind === "updateNsg",
    ).length;
    r.nicWrites = artifact?.plan?.writes?.filter(
      (w) => w.kind === "updateNic",
    ).length;
  }
  const ok = results.filter((r) => r.status === "ready");
  const ms = ok.map((r) => r.ms).sort((a, b) => a - b);
  // After the last object PUT returned: debounce, slot, service and poll.
  const after = ok.map((r) => r.ms - r.editMs).sort((a, b) => a - b);
  const edit = ok.map((r) => r.editMs).sort((a, b) => a - b);
  const rank = (p, values = ms) =>
    values[Math.min(values.length - 1, Math.ceil(p * values.length) - 1)];
  const summary = {
    phase: "summary",
    nics,
    editors,
    ready: ok.length,
    failed: results.filter((r) => r.error).map((r) => r.error.slice(0, 200)),
    blocked: results
      .filter((r) => r.status && r.status !== "ready")
      .map((r) => r.summary),
    p50Ms: rank(0.5),
    p95Ms: rank(0.95),
    maxMs: ms.at(-1),
    within2s: ms.filter((x) => x <= 2000).length,
    editP95Ms: rank(0.95, edit),
    afterEditP50Ms: rank(0.5, after),
    afterEditP95Ms: rank(0.95, after),
    waveMs,
    nicWrites: ok[0]?.nicWrites,
    edges: ok[0]?.edges,
    barriers: ok[0]?.barriers,
    shape: ok[0]?.shape,
    artifactParts: ok[0]?.artifactParts,
    planParts: ok[0]?.planParts,
    nsgWrites: ok[0]?.nsgWrites,
    artifactBytes: ok[0]?.artifactBytes,
  };
  console.log(JSON.stringify(summary));
  process.exitCode = ok.length === editors ? 0 : 1;
} finally {
  if (child.connected) {
    const done = once(child, "exit");
    child.disconnect();
    await done;
  }
  await db.destroy();
}
