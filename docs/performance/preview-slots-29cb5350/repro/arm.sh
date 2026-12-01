#!/bin/bash
# One fresh Full Estate wave. Usage, from the checkout under test:
#   arm.sh LABEL SLOTS SIZE [IDLE_MS] [REPLICAS]
# SLOTS is a number or "default" (no NSGFW_PREVIEW_WORKERS). IDLE_MS may be
# empty. REPLICAS > 1 runs that many API processes on one database.
set -euo pipefail
r=$(cd "$(dirname "$0")" && pwd)
run=$(dirname "$r")
label=$1 slots=$2 size=$3 idle=${4:-} replicas=${5:-1}
out="$run/out/$label"
pg="$run/pg-$label"
port=55942
mkdir -p "$out"
export PATH=/opt/homebrew/opt/node@24/bin:/opt/homebrew/opt/postgresql@17/bin:$PATH
b=apps/server/dist/bench
restore() {
  if [[ -d "$out/backup" ]]; then
    cp -R "$out/backup/." .
    (cd "$out/backup" && find . -type f) | while read -r f; do cmp "$out/backup/$f" "$f" || exit 1; done
  fi
}
stop() {
  restore
  if [[ -f "$out/sampler.pid" ]]; then kill "$(cat "$out/sampler.pid")" 2>/dev/null || true; fi
  if [[ -f "$pg/postmaster.pid" ]]; then pg_ctl -D "$pg" -m fast -w stop; fi
}
trap stop EXIT
trap 'exit 130' TERM INT
git rev-parse HEAD > "$out/commit.txt"
initdb -D "$pg" -U postgres --no-locale -A trust > "$out/init.log"
pg_ctl -D "$pg" -l "$out/pg.log" -o "-p $port -h 127.0.0.1 -k $run -c shared_preload_libraries=pg_stat_statements" -w start
export BENCH_WEB_ROOT="$PWD/apps/web/dist" BENCH_ISOLATED=1 DATABASE_URL="postgresql://postgres@127.0.0.1:$port/postgres" WORKER_LOG="$out/worker.jsonl" LOOP_LOG="$out/loop.jsonl"
if [[ $slots != default ]]; then export NSGFW_PREVIEW_WORKERS=$slots; fi
# Issue 212 candidates arrive through matrix.sh's SETTINGS column.
{ env | grep -E '^(NSGFW_PREVIEW_WORKERS|NSGFW_PREVIEW_DEBOUNCE_MS|NSGFW_RULE_WRITE_LIMIT|NSGFW_DATABASE_POOL_SIZE|BENCH_RULE_RESPONSE)=' || true; } | sort > "$out/settings.txt"
psql "$DATABASE_URL" -X -q -v ON_ERROR_STOP=1 -c 'create extension pg_stat_statements'
node "$b/setup.mjs" full > "$out/seed.jsonl"
du -sk "$pg" > "$out/disk.txt"
python3 "$r/instrument.py" "$PWD" "$out/backup"
python3 "$r/instrument_warm.py" "$PWD" "$out/backup"
python3 "$r/sample.py" "$PWD/$b/api.mjs" "$pg/postmaster.pid" "$out/samples.jsonl" &
echo $! > "$out/sampler.pid"
client="$b/client-$size.mjs"
if [[ -n $idle ]]; then client="$b/client-$size-idle.mjs"; export BENCH_IDLE_MS=$idle; fi
if [[ $replicas != 1 ]]; then client="$b/client-$size-replicas.mjs"; export BENCH_REPLICAS=$replicas; fi
# The parallel client gives each Editor its own thread, like its own browser.
if [[ ${BENCH_CLIENT:-} == par ]]; then client="$b/client-$size-par.mjs"; export BENCH_REPLICAS=$replicas BENCH_IDLE_MS=${idle:-0}; fi
rc=0
node "$client" full > "$out/client.log" 2>&1 || rc=$?
echo "client exit $rc" | tee "$out/client.rc"
wait "$(cat "$out/sampler.pid")" 2>/dev/null || true
rm "$out/sampler.pid"
restore
node "$b/details.mjs" "$size" 20 > "$out/details.jsonl"
node "$b/verify.mjs" "$out/client.log" > "$out/oracle.jsonl"
psql -AtX -v ON_ERROR_STOP=1 "$DATABASE_URL" -c "select jsonb_build_object('setId',set_id,'revision',revision,'result',result,'summary',summary)::text from change_set_preview where result->'edits'->-1->>'name' like 'e-$size-0-%' order by set_id" | gzip -n > "$out/persisted.ndjson.gz"
psql -AtX -v ON_ERROR_STOP=1 "$DATABASE_URL" -c "select jsonb_build_object('setId',\"setId\",'timestamp',\"timestamp\",'id',id)::text from audit_entry where action='createRule' order by id" > "$out/audit.jsonl"
psql -AtX -v ON_ERROR_STOP=1 "$DATABASE_URL" -c "select jsonb_build_object('query',left(query,160),'calls',calls,'totalMs',round(total_exec_time::numeric,1),'rows',rows)::text from pg_stat_statements order by total_exec_time desc limit 25" > "$out/statements.jsonl"
du -sk "$pg" >> "$out/disk.txt"
pg_ctl -D "$pg" -m fast -w stop
rm -rf "$pg"
