"""Add diagnostics to a disposable JS build. Save the original bytes for the oracle."""
from pathlib import Path
import sys

root, backup = map(Path, sys.argv[1:])
def replace(name, before, after):
    path = root / name
    original = backup / name
    if not original.exists():
        original.parent.mkdir(parents=True, exist_ok=True)
        original.write_bytes(path.read_bytes())
    text = path.read_text()
    assert text.count(before) == 1, (name, before)
    path.write_text(text.replace(before, after))

worker = "apps/server/dist/preview-worker.js"
replace(worker, "async function compute(job) {", """import { appendFileSync } from "node:fs";
import { threadId } from "node:worker_threads";
const event = (data) => appendFileSync(process.env.WORKER_LOG, JSON.stringify({threadId, ...data}) + "\\n");
event({type:"start"});
async function compute(job) {
    const usage = process.threadCpuUsage();
    const start = performance.now();
    const m = globalThis.jobMetrics = {
        type: "job", id:job.set_id, revision:job.revision, calls:0, samples:0,
        sampleUs:0, seeded:parseInt(job.set_id.slice(0,8),16), pinnedHit:false, deployedHit:false
    };
""")
replace(worker, "await finishPreview(db, job, artifact);", """m.written = await finishPreview(db, job, artifact);""")
replace(worker, "port.postMessage(job.claim);", """const end = process.threadCpuUsage(usage);
        event({...m, serviceMs:performance.now()-start, serviceCpuMs:(end.user+end.system)/1000, rss:process.memoryUsage.rss()});
        port.postMessage(job.claim);""")
incremental = "packages/engine/dist/incremental.js"
replace(incremental, "const read = rangeReader();", """const m = globalThis.jobMetrics;
    const usage = m && process.threadCpuUsage();
    if (m) m.geometry = true;
    const read = rangeReader();""")
replace(incremental, "const { affected, targets: editTargets,", """if(m) {
        const end = process.threadCpuUsage(usage);
        m.geometry = false;
        m.geometryMs = (end.system+end.user)/1000;
    }
    const { affected, targets: editTargets,""")
replace("packages/engine/dist/prefixes.js", "export function addressRange(prefix) {", """export function addressRange(prefix) {
    const m = globalThis.jobMetrics;
    if (!m?.geometry) return readRange(prefix);
    // Exact call count, time approximately 1/32 of calls, spread across the stage.
    if ((Math.imul(++m.calls + m.seeded, 0x9e3779b1) >>> 27) !== 0) return readRange(prefix);
    const start = process.threadCpuUsage();
    const range = readRange(prefix);
    const end = process.threadCpuUsage(start);
    m.samples++;
    m.sampleUs += end.system + end.user;
    return range;
}
function readRange(prefix) {""")
for filename, flag, source in [
    ("pinned-translation", "pinnedHit", "cached.translation"),
    ("preview-deployed-state", "deployedHit", "cached.resources"),
]:
    replace("packages/db/dist/" + filename + ".js", "return " + source + ";",
            "{ if(globalThis.jobMetrics) globalThis.jobMetrics." + flag + "=true; return " + source + "; }")
db = "packages/db/dist/draft-previews.js"
replace(db, "export async function claimPreview(db) {", """import {appendFileSync} from "node:fs";
const traceClaim = (type, row, count) => appendFileSync(process.env.WORKER_LOG, JSON.stringify({type, id:row.set_id, revision:row.revision, count})+"\\n");
export async function claimPreview(db) {""")
replace(db, "r.revision,r.claim`.execute(db);\n    return rows[0];",
        "r.revision,r.claim`.execute(db);\n    if (rows[0]) traceClaim('claim', rows[0], 1);\n    return rows[0];")
replace(db, "and claim=${claim.claim}`.execute(db);", """and claim=${claim.claim}`.execute(db).then(r => {
        traceClaim('release', claim, Number(r.numAffectedRows)); return r;
    });""")
