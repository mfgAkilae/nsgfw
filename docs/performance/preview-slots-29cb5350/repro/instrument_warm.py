"""Log each worker warm-up and the worker isolate's heap at job end.

Runs after instrument.py on the same checkout. A checkout without warm-up
(the control) keeps only the job instrumentation."""
from pathlib import Path
import sys

root, backup = map(Path, sys.argv[1:])
name = "apps/server/dist/preview-worker.js"
path, original = root / name, backup / name
if not original.exists():
    original.parent.mkdir(parents=True, exist_ok=True)
    original.write_bytes(path.read_bytes())
data = path.read_text()
job_log = "log({...m,endWall:Date.now(),rss:process.memoryUsage.rss()});"
assert data.count(job_log) == 1
data = data.replace(job_log, "log({...m,endWall:Date.now(),rss:process.memoryUsage.rss(),heapUsed:__heap().used_heap_size});")
warm = "    warming = loadPreview\n        .warm(tenantId)\n"
if warm in data:
    assert data.count(warm) == 1
    data = data.replace(warm, warm.replace("    warming", "    const warmStart = performance.now(), warmWall = Date.now(), warmCpu = process.threadCpuUsage();\n    warming", 1)
        + "        .then((loaded) => { __warmLog(warmStart, warmWall, warmCpu, loaded); return loaded; }, (error) => { __warmLog(warmStart, warmWall, warmCpu, undefined, error); throw error; })\n")
# Imports and function declarations are hoisted, so the module-level warm-up can log.
data = '''import { appendFileSync as __append } from "node:fs";
import { threadId as __thread } from "node:worker_threads";
import { getHeapStatistics as __heap } from "node:v8";
function __warmLog(start, wall, cpu, loaded, error) {
    const { user, system } = process.threadCpuUsage(cpu);
    __append(process.env.WORKER_LOG, JSON.stringify({ threadId: __thread, type: "warm", startWall: wall, endWall: Date.now(), ms: performance.now() - start, cpuMs: (user + system) / 1000, loaded: Boolean(loaded), resources: loaded?.resources?.length, error: error ? String(error.message ?? error).slice(0, 200) : undefined, heapUsed: __heap().used_heap_size, rss: process.memoryUsage.rss() }) + "\\n");
}
''' + data
old = 'JSON.stringify({threadId,...row})'
assert data.count(old) == 1
data = data.replace(old, 'JSON.stringify({pid:process.pid,threadId,...row})')
path.write_text(data)

def patch(name, old, new, header=""):
    path, original = root / name, backup / name
    if not original.exists():
        original.parent.mkdir(parents=True, exist_ok=True)
        original.write_bytes(path.read_bytes())
    text = path.read_text()
    assert text.count(old) == 1, (name, old)
    path.write_text(header + text.replace(old, new))

patch("packages/db/dist/draft-previews.js", "JSON.stringify({type,id:row.set_id", "JSON.stringify({type,pid:process.pid,id:row.set_id")
# Dispatcher timing on the API main thread: slow ticks, late timers and
# occupancy changes.
patch("apps/server/dist/preview-pool.js", "            polling = tick()\n", "            polling = __tick(tick, slots)\n", """import { appendFileSync as __append } from "node:fs";
let __last = 0;
function __tick(tick, slots) {
    const wall = Date.now(), start = performance.now(), gap = __last ? wall - __last : 0, before = slots.filter((s) => s.job).length;
    __last = wall;
    return tick().finally(() => {
        const ms = performance.now() - start, after = slots.filter((s) => s.job).length;
        if (ms > 20 || gap > 150 || after !== before)
            __append(process.env.WORKER_LOG, JSON.stringify({ type: "tick", pid: process.pid, wall, ms, gap, before, after, slots: slots.length }) + "\\n");
    });
}
""")
