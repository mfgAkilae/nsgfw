#!/bin/bash
# Client variant for API processes started elsewhere: BENCH_ORIGINS lists
# their origins, and Editor i uses origin i mod count. Run after prepare.sh.
set -euo pipefail
b=apps/server/dist/bench
for size in 200 201; do python3 - "$b/client-$size-replicas.mjs" > "$b/client-$size-external.mjs" <<'PY'
import sys
s = open(sys.argv[1]).read()
old_start = "  for (let n = 0; n < Number(process.env.BENCH_REPLICAS); n++) {"
end = "    origins.push(origin);\n  }\n"
i, j = s.index(old_start), s.index(end) + len(end)
s = s[:i] + "  origins.push(...process.env.BENCH_ORIGINS.split(\",\"));\n  origin = origins[0];\n" + s[j:]
sys.stdout.write(s)
PY
done
for size in 200 201; do python3 "$(dirname "$0")/prepare-par.py" "$b/client-$size-external.mjs" "$b/client-$size-external-par.mjs"; done
shasum -a 256 "$b"/client-*-external*.mjs
# The containers have no host sampler. The API's own 250 ms monitor also
# records its resident set and CPU time there.
python3 - "$b/api.mjs" <<'PY'
import sys
path = sys.argv[1]
s = open(path).read()
old = "meanMs: h.mean / 1e6 }"
if "rssKiB" not in s:
    assert s.count(old) == 1
    s = s.replace(old, "meanMs: h.mean / 1e6, rssKiB: process.memoryUsage.rss() / 1024, cpuSeconds: (process.cpuUsage().user + process.cpuUsage().system) / 1e6 }")
    open(path, "w").write(s)
PY
shasum -a 256 "$b/api.mjs"
