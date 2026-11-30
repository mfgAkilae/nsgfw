import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { performance } from "node:perf_hooks";
import { sql } from "kysely";

export function apiCounters() {
  const read = (p) => readFileSync("/sys/fs/cgroup/" + p, "utf8").trim();
  return { at: performance.timeOrigin + performance.now(),
    cpu: read("cpu.stat"), mem: read("memory.current"), peak: read("memory.peak"),
    memStat: read("memory.stat"), cpuMax: read("cpu.max"), memMax: read("memory.max"),
    swapMax: read("memory.swap.max"), rss: process.memoryUsage.rss(),
    maxRSS: process.resourceUsage().maxRSS, availableParallelism: availableParallelism() };
}

export async function recordSizing(db, origin, phase) {
  const [api, result] = await Promise.all([
    fetch(origin + "/bench-sizing-counters").then(r => r.json()),
    sql`select extract(epoch from clock_timestamp())*1000 as at,
        pg_read_file('/sys/fs/cgroup/cpu.stat') as cpu,
        pg_read_file('/sys/fs/cgroup/memory.stat') as "memStat",
        pg_read_file('/sys/fs/cgroup/memory.current') as mem,
        pg_read_file('/sys/fs/cgroup/memory.peak') as peak,
        pg_read_file('/sys/fs/cgroup/cpu.max') as "cpuMax",
        pg_read_file('/sys/fs/cgroup/memory.max') as "memMax",
        pg_read_file('/sys/fs/cgroup/memory.swap.max') as "swapMax",
        pg_read_file('/proc/stat',0,240) as vmcpu`.execute(db)
  ]);
  console.log(JSON.stringify({ sizing: { phase, api, db: result.rows[0] } }));
}
