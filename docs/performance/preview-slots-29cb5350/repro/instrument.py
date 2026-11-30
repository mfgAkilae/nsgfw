"""Time the real worker in its emitted JS. Restore the saved bytes for the oracle."""
from pathlib import Path
import sys

root, backup = map(Path, sys.argv[1:])

def replace(name, before, after):
    path = root / name
    original = backup / name
    if not original.exists():
        original.parent.mkdir(parents=True, exist_ok=True)
        original.write_bytes(path.read_bytes())
    data = path.read_text()
    assert data.count(before) == 1, (name, before)
    path.write_text(data.replace(before, after))

worker = "apps/server/dist/preview-worker.js"
replace(worker, "async function compute(job) {", """import { appendFileSync } from "node:fs";
import { threadId } from "node:worker_threads";
const log = row => appendFileSync(process.env.WORKER_LOG, JSON.stringify({threadId,...row})+"\\n");
const start = () => [performance.now(), process.threadCpuUsage()];
const stop = ([t,cpu], stage) => {
    const {user,system} = process.threadCpuUsage(cpu);
    m[stage+"Ms"] = performance.now()-t;
    m[stage+"CpuMs"] = (user+system)/1000;
};
let m;
globalThis.stage = (name, fn) => {
    const t = start();
    try { return fn(); } finally { stop(t, name); }
};
const asyncStage = async (name, fn) => {
    const t = start();
    try { return await fn(); } finally { stop(t, name); }
};
log({type:"start"});
async function compute(job) {
    const total = start();
    m = {type:"job",id:job.set_id,revision:job.revision,startWall:Date.now(),pinnedHit:false,deployedHit:false};
    globalThis.jobMetrics=m;""")
for stage, expr in [("load","loadPreview(job)"),("renew","renewPreview(db, job)"),("publish","finishPreview(db, job, artifact)")]:
    old = "await "+expr
    new = f'await asyncStage("{stage}", () => {expr})'
    replace(worker,old,("m.written = " if stage=="publish" else "")+new)
for stage, expr in [("materialize","materializePreview(input)"),("engine","computeDraftPreview(draft, undefined, comparisonFor(input))")]:
    replace(worker, expr, f'globalThis.stage("{stage}", () => {expr})')
replace(worker, "port.postMessage(job.claim);", """stop(total,"service");
        log({...m,endWall:Date.now(),rss:process.memoryUsage.rss()});
        port.postMessage(job.claim);""")
db = "packages/db/dist/draft-previews.js"
for stage, expr in [("baseline","previewRuleBase(base, source.internalAddressSpace)"),("replay","replayRules(baseline.rules, rules)"),("validate","rulesAgainstCatalog(baseline).parse(candidate.rules)")]:
    if stage=="validate" and expr not in (root/db).read_text():
        # Candidate measures the entire validation decision, including fallback.
        expr="parsePreviewRules(base, baseline, candidate.rules, singleEdit)"
    replace(db, expr, f'(globalThis.stage ?? ((_, fn) => fn()))("{stage}", () => {expr})')
for filename, flag, source in [("pinned-translation","pinnedHit","cached.translation"),("preview-deployed-state","deployedHit","cached.resources")]:
    replace("packages/db/dist/"+filename+".js", "return "+source+";", "{ if(globalThis.jobMetrics) globalThis.jobMetrics."+flag+"=true; return "+source+"; }")
replace(db, "export async function claimPreview(db) {", """import {appendFileSync} from "node:fs";
const trace = (type, row, count) => appendFileSync(process.env.WORKER_LOG, JSON.stringify({type,id:row.set_id,revision:row.revision,count,wall:Date.now()})+"\\n");
export async function claimPreview(db) {""")
replace(db, 'r.revision,r.claim`.execute(db);\n    return rows[0];', 'r.revision,r.claim`.execute(db);\n    if(rows[0]) trace("claim",rows[0],1);\n    return rows[0];')
replace(db, 'and claim=${claim.claim}`.execute(db);','and claim=${claim.claim}`.execute(db).then(r => { trace("release",claim,Number(r.numAffectedRows)); return r; });')
