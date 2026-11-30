import "./stages.mjs";
import { registerHooks } from "node:module";
import { isMainThread, threadId } from "node:worker_threads";
import { performance } from "node:perf_hooks";

globalThis.sizingStage = (event, job, detail) => {
  const cpu = process.threadCpuUsage();
  console.log(JSON.stringify({ workerStage: { event, threadId, set: job.set_id,
    claim: job.claim, at: performance.timeOrigin + performance.now(),
    cpuUs: cpu.user + cpu.system, detail } }));
};

function once(source, old, replacement) {
  if (source.split(old).length !== 2) throw Error("Sizing probe anchor: " + old);
  return source.replace(old, replacement);
}

registerHooks({ load(url, context, next) {
  const out = next(url, context);
  const pool = isMainThread && url.endsWith("/dist/preview-pool.js");
  const worker = !isMainThread && url.endsWith("/dist/preview-worker.js");
  if (!pool && !worker) return out;
  let s = out.source.toString().replaceAll("\r\n", "\n");
  if (pool) {
    s = once(s, "execArgv: []", 'execArgv: ["--import=/app/apps/server/bench/sizing-probe.mjs"]');
    s = once(s, "slot.job = job;", 'slot.job = job; globalThis.sizingStage("dispatch", job);');
  }
  if (worker) {
    for (const [anchor, name] of [
      ["const input = await loadPreview(job);", "load"],
      ["if (!input ||", "loaded"],
      ["const draft = materializePreview(input);", "materialize"],
      ["artifact = computeDraftPreview(draft);", "engine"],
      ["await finishPreview(db, job, artifact);", "persist"],
      ["await releasePreview(db, job)", "retry"],
      ["port.postMessage(job.claim);", "ack"],
    ]) s = once(s, anchor, 'globalThis.sizingStage("' + name + '", job);\n' + anchor);
  }
  return { ...out, source: s };
} });
