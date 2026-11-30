#!/bin/bash
set -euo pipefail
r=$(cd "$(dirname "$0")" && pwd)
pg="$r/pg-201"
export PATH=/opt/homebrew/opt/node@24/bin:/opt/homebrew/opt/postgresql@17/bin:$PATH
port=55942
trap 'pg_ctl -D "$pg" -m fast -w stop' EXIT
trap 'exit 130' TERM INT
pg_ctl -D "$pg" -l "$r/ui-pg.log" -o "-p $port -h 127.0.0.1 -k $r -c shared_preload_libraries=pg_stat_statements" -w start
export BOUNDARY_OUT=$r BENCH_WEB_ROOT="$PWD/apps/web/dist" BENCH_ISOLATED=1 DATABASE_URL="postgresql://postgres@127.0.0.1:$port/postgres"
sed -e 's|"https://bench.invalid"|"http://127.0.0.1:55943"|' -e 's|port: process.send ? 0 : 8080|port: 55943|' apps/server/dist/bench/api.mjs > apps/server/dist/bench/ui-api.mjs
cp "$r/ui.mjs" apps/server/dist/bench/ui.mjs
node apps/server/dist/bench/ui.mjs > "$r/ui-client.log"
