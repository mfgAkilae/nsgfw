"""Instrument an isolated TypeScript emit of either measured arm."""
from pathlib import Path
import sys

root, backups = map(Path, sys.argv[1:])
def change(name, before, after):
    path = root / name
    backup = backups / name
    if not backup.exists():
        backup.parent.mkdir(parents=True, exist_ok=True)
        backup.write_bytes(path.read_bytes())
    source = path.read_text()
    assert source.count(before) == 1, (name, before)
    path.write_text(source.replace(before, after))

worker = "apps/server/dist/preview-worker.js"
change(worker, "async function compute(job) {", """import { appendFileSync } from 'node:fs';
import { threadId } from 'node:worker_threads';
globalThis.startPhase = () => [performance.now(), process.threadCpuUsage()];
globalThis.endPhase = (name, [t,c]) => {
  const cpu = process.threadCpuUsage(c);
  globalThis.jobMetrics[name] = [performance.now()-t, (cpu.user+cpu.system)/1000];
};
async function compute(job) {
  const ts = globalThis.startPhase();
  globalThis.jobMetrics = { id: job.set_id, revision: job.revision, threadId,
    dueMs: Number(job.bench_due_ms), contexts: 0, deployedHit: false, pinnedHit: false };
""")
change(worker, "edits = draft.edits;", "edits = draft.edits; const tc = globalThis.startPhase();")
change(worker, "artifact = computeDraftPreview(draft, undefined, comparisonFor(input));",
       'artifact = computeDraftPreview(draft, undefined, comparisonFor(input)); globalThis.endPhase("compute",tc);')
change(worker, "await finishPreview(db, job, artifact);", """const written = await finishPreview(db, job, artifact);
    globalThis.endPhase('service', ts);
    appendFileSync(process.env.WORKER_LOG, JSON.stringify({...globalThis.jobMetrics, written})+'\\n');""")
change("packages/db/dist/draft-previews.js", "returning r.set_id,r.revision,r.claim`",
       "returning r.set_id,r.revision,r.claim, extract(epoch from clock_timestamp()-r.due_at)*1000 as bench_due_ms`")
js = "packages/engine/dist/incremental.js"
change(js, "const read = rangeReader();", "const tg=globalThis.startPhase?.(); const read=rangeReader();")
change(js, "const { affected, targets: editTargets,", 'globalThis.endPhase?.("context",tg); const td=globalThis.startPhase?.(); const { affected, targets: editTargets,')
change(js, "} = dependencies(before, after, movedRuleIds, layoutMoveIds);", '} = dependencies(before, after, movedRuleIds, layoutMoveIds); globalThis.endPhase?.("dependencies",td);')
js = "packages/engine/dist/dependencies.js"
change(js, "const coverage = resolveCoverage(", "if (globalThis.jobMetrics) globalThis.jobMetrics.contexts++; const coverage = resolveCoverage(")
change("packages/db/dist/preview-deployed-state.js","return cached.resources;", "{if(globalThis.jobMetrics) globalThis.jobMetrics.deployedHit=true; return cached.resources;}")
change("packages/db/dist/pinned-translation.js","return cached.translation;", "{if(globalThis.jobMetrics) globalThis.jobMetrics.pinnedHit=true; return cached.translation;}")
change("apps/server/dist/preview-policy-comparison.js","if (cached)\n            return cached;", 'if (cached) {globalThis.jobMetrics.comparator="warm"; return cached;} globalThis.jobMetrics.comparator="cold";')
