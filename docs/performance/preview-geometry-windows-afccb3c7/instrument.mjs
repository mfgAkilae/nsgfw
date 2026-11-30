// Benchmark-only Node preload. The runner mounts this outside the product image.
import { registerHooks } from "node:module";
import { threadId } from "node:worker_threads";

const probe = { threadId, geometry: null };
globalThis.__geometrySizing = probe;
function once(source, before, after) {
  if (source.split(before).length !== 2) throw Error("Unexpected emit: " + before);
  return source.replace(before, () => after);
}

registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (!/\/(preview-pool|preview-worker|draft-previews|draft-preview)\.js$/.test(url))
      return loaded;
    let source = Buffer.from(loaded.source).toString();
    if (url.endsWith("/preview-pool.js")) {
      source = once(source, "execArgv: []", 'execArgv: ["--import", "/app/apps/server/bench/instrument.mjs"]');
    } else if (url.endsWith("/draft-previews.js")) {
      const columns = "returning r.set_id,r.revision,r.claim";
      source = once(source, columns, columns +
        ",extract(epoch from clock_timestamp()-r.due_at)*1000 as bench_due_ms");
    } else if (url.endsWith("/preview-worker.js")) {
      source = once(source, "async function compute(job) {", `async function compute(job) {
        const start = performance.now();
        const cpu = process.threadCpuUsage();
        globalThis.__geometrySizing.geometry = null;`);
      source = once(source, "await finishPreview(db, job, artifact);", `
        const wrote = await finishPreview(db, job, artifact);
        const elapsedMs = performance.now() - start;
        const used = process.threadCpuUsage(cpu);
        console.log(JSON.stringify({phase:"bench-worker",set:job.set_id,revision:job.revision,
          version:input.baseVersion,wrote,dueToClaimMs:Number(job.bench_due_ms),elapsedMs,
          cpuMs:(used.user+used.system)/1000,...globalThis.__geometrySizing}));`);
    } else if (source.includes("function createPreviewTranslator(")) {
      source = once(source, "let coverage = versions.get(stored);",
        'let coverage = versions.get(stored); globalThis.__geometrySizing.geometry = coverage ? "hit" : "build";');
    }
    return { ...loaded, source };
  },
});
