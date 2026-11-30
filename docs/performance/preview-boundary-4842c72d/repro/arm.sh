#!/bin/bash
set -euo pipefail
r=$(cd "$(dirname "$0")" && pwd)
label=$1
pg="$r/pg-$label"
export PATH=/opt/homebrew/opt/node@24/bin:/opt/homebrew/opt/postgresql@17/bin:$PATH
case "$label" in
 probe) sizes="200 201"; seed=pilot; profile=boundary; editors=2; port=55941;;
 200|201) sizes=$label; seed=full; profile=full; editors=20; port=55942;;
 *) exit 2;;
esac
b=apps/server/dist/bench
restore() {
 if [[ -d "$r/backup-$label" ]]; then
  cp -R "$r/backup-$label/." .
  (cd "$r/backup-$label" && find . -type f) | while read -r f; do cmp "$r/backup-$label/$f" "$f" || exit 1; done
 fi
}
stop() {
 restore
 if [[ -f "$pg/postmaster.pid" ]]; then pg_ctl -D "$pg" -m fast -w stop; fi
}
trap stop EXIT
trap 'exit 130' TERM INT
initdb -D "$pg" -U postgres --no-locale -A trust > "$r/$label-init.log"
pg_ctl -D "$pg" -l "$r/$label-pg.log" -o "-p $port -h 127.0.0.1 -k $r -c shared_preload_libraries=pg_stat_statements" -w start
export BENCH_WEB_ROOT="$PWD/apps/web/dist" BENCH_ISOLATED=1 DATABASE_URL="postgresql://postgres@127.0.0.1:$port/postgres" WORKER_LOG="$r/$label-worker.jsonl"
psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -c 'create extension pg_stat_statements'
node "$b/setup.mjs" "$seed" > "$r/$label-seed.jsonl"
du -sk "$pg"
df -Pk "$pg"
for size in $sizes; do
 if [[ $label != probe ]]; then python3 "$r/instrument.py" "$PWD" "$r/backup-$label"; fi
 rc=0
 node "$b/client-$size.mjs" "$profile" > "$r/$label-$size-client.log" 2>&1 || rc=$?
 echo "client $size exit $rc"
 restore
 node "$b/details.mjs" "$size" "$editors" > "$r/$label-$size-details.jsonl"
 node "$b/verify.mjs" "$r/$label-$size-client.log" > "$r/$label-$size-oracle.jsonl"
done
du -sk "$pg"
df -Pk "$pg"
