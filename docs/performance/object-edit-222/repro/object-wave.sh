#!/bin/bash
# One issue 222 wave against a PostgreSQL server that holds a seeded template
# database. From the checkout under test, after `pnpm build` and prepare.sh:
#   object-wave.sh OUT SERVER_URL TEMPLATE NICS EDITORS [node options]
# SERVER_URL is postgresql://user@host:port without a database. Seed the
# template once with
#   DATABASE_URL=SERVER_URL/TEMPLATE node apps/server/dist/bench/member-setup.mjs full NICS strict
# Each wave runs on a fresh copy named bench, so every wave starts from the
# same Deployed state and an empty Change set history. PSQL overrides the
# admin client, for example "docker exec -i CONTAINER psql -U postgres -d postgres".
set -euo pipefail
out=$1 server=$2 template=$3 nics=$4 editors=$5
shift 5
mkdir -p "$out"
git rev-parse HEAD > "$out/commit.txt"
git diff --stat >> "$out/commit.txt"
${PSQL:-psql $server/postgres} -q -c "drop database if exists bench with (force)" \
  -c "create database bench template $template"
export BENCH_WEB_ROOT="$PWD/apps/web/dist" DATABASE_URL="$server/bench"
rc=0
node "$@" apps/server/dist/bench/object-client.mjs "$nics" "$editors" > "$out/client.log" 2>&1 || rc=$?
echo "client exit $rc" | tee "$out/client.rc"
grep '"phase":"summary"' "$out/client.log" | tee "$out/summary.json"
