#!/bin/bash
# Install the pinned #128 bench inputs into the current checkout's dist.
# $1 is the repro directory, $2 the product repository holding the
# historical commits (6c92c41e, d62d5302) and the boundary harness.
set -euo pipefail
r=$1 repo=$2
b=apps/server/dist/bench
mkdir -p "$b"
g() { git -C "$repo" show "$1"; }
g 6c92c41e:apps/server/bench/estate.mjs > "$b/estate.mjs"
g 6c92c41e:apps/server/bench/statements.mjs > "$b/statements.mjs"
g 6c92c41e:apps/server/bench/progress.mjs > "$b/progress.mjs"
g d62d5302:docs/performance/windows-128/setup.mjs | sed -e '/^assert.equal(process.env.DATABASE_URL,/d' -e '/^requireLimits();/d' > "$b/setup.mjs"
# The diagnostic API passes the slot count the way the server's startup
# configuration does. Older checkouts ignore the extra option.
g 4842c72d:docs/performance/preview-pool-repro/diagnostic-api.mjs | python3 -c '
import sys
s = sys.stdin.read().replace("../dist/http.js", "../http.js")
old = "  accessContact: \"\",\n"
assert s.count(old) == 1
s = s.replace(old, old + "  ...(process.env.NSGFW_PREVIEW_WORKERS && { previewWorkers: Number(process.env.NSGFW_PREVIEW_WORKERS) }),\n"
  + "  ...(__setting(\"NSGFW_RULE_WRITE_LIMIT\") !== undefined && { ruleWriteLimit: __setting(\"NSGFW_RULE_WRITE_LIMIT\") }),\n")
# Issue 212 candidates. Checkouts without them ignore the extra options.
db = "const db = openDatabase(process.env.DATABASE_URL);\n"
assert s.count(db) == 1
s = s.replace(db, """const __setting = (name) => {
  const value = process.env[name];
  if (value === undefined || value === "") return undefined;
  if (!/^\\d+$/.test(value)) throw new Error(name + " must be a non-negative integer.");
  return Number(value);
};
if ((__setting("NSGFW_RULE_WRITE_LIMIT") ?? 4) > (__setting("NSGFW_DATABASE_POOL_SIZE") ?? 10) - 4)
  throw new Error("NSGFW_RULE_WRITE_LIMIT must leave 4 of the NSGFW_DATABASE_POOL_SIZE connections free.");
const db = openDatabase(process.env.DATABASE_URL, "runtime", {
  ...(__setting("NSGFW_DATABASE_POOL_SIZE") !== undefined && { poolSize: __setting("NSGFW_DATABASE_POOL_SIZE") }),
  ...(__setting("NSGFW_PREVIEW_DEBOUNCE_MS") !== undefined && { previewDebounceMs: __setting("NSGFW_PREVIEW_DEBOUNCE_MS") }),
});
console.log(JSON.stringify({ phase: "api settings", pid: process.pid, ...Object.fromEntries(["NSGFW_PREVIEW_WORKERS", "NSGFW_PREVIEW_DEBOUNCE_MS", "NSGFW_RULE_WRITE_LIMIT", "NSGFW_DATABASE_POOL_SIZE"].map((name) => [name, process.env[name] ?? null])) }));
""")
s = """import { monitorEventLoopDelay as __loop } from "node:perf_hooks";
import { appendFileSync as __append } from "node:fs";
if (process.env.LOOP_LOG) {
  const h = __loop({ resolution: 10 });
  h.enable();
  setInterval(() => {
    __append(process.env.LOOP_LOG, JSON.stringify({ pid: process.pid, wall: Date.now(), maxMs: h.max / 1e6, p50Ms: h.percentile(50) / 1e6, meanMs: h.mean / 1e6 }) + "\\n");
    h.reset();
  }, 250).unref();
}
""" + s
sys.stdout.write(s)' > "$b/api.mjs"
g 4842c72d:docs/performance/preview-pool-repro/focused-client.mjs > "$b/focused-client.mjs"
g 4842c72d:docs/performance/preview-positive-debffec/native-client.patch > "$b/native.patch"
patch -s -o "$b/native.mjs" "$b/focused-client.mjs" < "$b/native.patch"
rm "$b/focused-client.mjs" "$b/native.patch"
for size in 200 201; do sed "s/^const sizes = \\[1\\];$/const sizes = [$size];/" "$b/native.mjs" > "$b/client-$size.mjs"; done
# Settled variant: wait BENCH_IDLE_MS after the sessions exist and before the
# burst, as on a replica that has been serving for a while.
for size in 200 201; do python3 -c '
import sys
s = open(sys.argv[1]).read()
old = "      console.log(\n        JSON.stringify({ phase: \"starting samples\""
assert s.count(old) == 1
s = s.replace(old, "      await delay(Number(process.env.BENCH_IDLE_MS ?? 0));\n      console.log(JSON.stringify({ phase: \"idle\", ms: Number(process.env.BENCH_IDLE_MS ?? 0), wall: Date.now() }));\n" + old)
sys.stdout.write(s)' "$b/client-$size.mjs" > "$b/client-$size-idle.mjs"; done
# Replica variant: BENCH_REPLICAS API processes share the database. Editor i
# sends all its requests to replica i mod BENCH_REPLICAS.
for size in 200 201; do python3 - "$b/client-$size-idle.mjs" > "$b/client-$size-replicas.mjs" <<'PY'
import sys
s = open(sys.argv[1]).read()
def rep(old, new):
    global s
    assert s.count(old) == 1, old
    s = s.replace(old, new)
rep("let child;\n", "let child;\nconst children = [];\nconst originOf = new Map();\nconst origins = [];\n")
rep("""  if (true) {
    child = fork(new URL("./api.mjs", import.meta.url), [], {
      env: { ...process.env, DATABASE_URL: url.href },
    });""", """  for (let n = 0; n < Number(process.env.BENCH_REPLICAS); n++) {
    child = fork(new URL("./api.mjs", import.meta.url), [], {
      env: { ...process.env, DATABASE_URL: url.href },
    });
    children.push(child);""")
rep("""    [origin] = await Promise.race([once(child, "message"), exit]);
  }""", """    [origin] = await Promise.race([once(child, "message"), exit]);
    origins.push(origin);
  }""")
rep("const res = await fetch(origin + path,", "const res = await fetch((originOf.get(cookie) ?? origin) + path,")
rep("""        const { cookie, principal } = await session(db, id);
""", """        const { cookie, principal } = await session(db, id);
        originOf.set(cookie, origins[i % origins.length]);
""")
rep("""  if (child?.connected) {
    const done = once(child, "exit");
    child.disconnect();
    await done;
  }""", """  for (const replica of children)
    if (replica.connected) {
      const done = once(replica, "exit");
      replica.disconnect();
      await done;
    }""")
sys.stdout.write(s)
PY
done
g 4842c72d:docs/performance/preview-positive-debffec/verify.mjs > "$b/verify.mjs"
cp "$r/details.mjs" "$b/details.mjs"
# Parallel Editors: each Editor's PUT and polls in its own thread.
for size in 200 201; do python3 "$r/prepare-par.py" "$b/client-$size-replicas.mjs" "$b/client-$size-par.mjs"; done
cd "$b"
shasum -a 256 -c <<'HASH'
199b371d492809b378fa305c7bea545c0c013d175206e10fb888fc56ac671668  native.mjs
d3e456e7ee359221cf39f1747cdb4ad1ca932388f6b4ae2bdc37a3640a753297  estate.mjs
42f07287bbdb806b265935f07e3c9a7c0125bd44a6e1e3dc33faeb3251ac1f1a  client-200.mjs
42338d25130755fcd30b64f2cfafc5a4b6a25334ec0987557078e78625ea4311  client-201.mjs
HASH
shasum -a 256 *.mjs
