import "./stages.mjs";
import { registerHooks } from "node:module";
import { isMainThread, threadId } from "node:worker_threads";
import { performance } from "node:perf_hooks";
import { writeSync } from "node:fs";

globalThis.sizingStage = (event, job, detail) => {
  const cpu = process.threadCpuUsage();
  if (event === "load") globalThis.sizingJob = job;
  writeSync(1, JSON.stringify({ workerStage: { event, threadId, set: job.set_id,
    claim: job.claim, at: performance.timeOrigin + performance.now(),
    cpuUs: cpu.user + cpu.system, detail } }) + "\n");
};

function once(source, old, replacement) {
  if (source.split(old).length !== 2) throw Error("Sizing probe anchor: " + old);
  return source.replace(old, replacement);
}

registerHooks({ load(url, context, next) {
  const out = next(url, context);
  const pool = isMainThread && url.endsWith("/dist/preview-pool.js");
  const worker = !isMainThread && url.endsWith("/dist/preview-worker.js");
  const deployed = !isMainThread && url.endsWith("/dist/preview-deployed-state.js");
  if (!pool && !worker && !deployed) return out;
  let s = out.source.toString().replaceAll("\r\n", "\n");
  if (pool) {
    s = once(s, "execArgv: []", 'execArgv: ["--import=/app/apps/server/bench/sizing-probe.mjs"]');
    s = once(s, "slot.job = job;", 'slot.job = job; globalThis.sizingStage("dispatch", job);');
    s = once(s, "const { worker, job } = slot;", 'const { worker, job } = slot; if (job) globalThis.sizingStage("cancelSlot", job);');
  }
  if (deployed) {
    for (const [anchor, event] of [
      ["const signature = await tupleSignature(trx, tenant, binding);", "signatureRead"],
      ["if (retained === cached && signature === cached.signature)", "signatureReturned"],
      ["const loaded = await loadResources(trx, tenant, binding);", "fullRead"],
      ["if (!loaded)", "fullReturned"],
    ]) s = once(s, anchor, 'globalThis.sizingStage("' + event + '", globalThis.sizingJob);\n' + anchor);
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
    s = once(s, "await finishPreview(db, job, artifact);", 'const inserted = await finishPreview(db, job, artifact); globalThis.sizingStage("finishReturned",job,inserted);');
    s = once(s, 'catch {\n        globalThis.sizingStage("retry", job);', 'catch (error) {\n        globalThis.sizingStage("retry",job,{ code:error?.code, message:String(error?.message).slice(0,160) });');
  }
  return { ...out, source: s };
} });
