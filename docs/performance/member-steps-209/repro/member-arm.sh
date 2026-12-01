#!/bin/bash
# One issue 209 wave on a fresh PostgreSQL cluster. From the checkout under
# test, after `pnpm build` and prepare.sh:
#   member-arm.sh LABEL SLOTS PROFILE NICS POSTURE [EDITORS [VARIANT [SPOKES]]]
# SLOTS is a number or "default"; PROFILE is pilot (204 Zones) or full
# (20,000 Zones, the design target); POSTURE is strict or
# destination-enforced for the app Zone; VARIANT and SPOKES as in
# member-setup.mjs (issue 230).
set -euo pipefail
r=$(cd "$(dirname "$0")" && pwd)
run=$(dirname "$r")
label=$1 slots=$2 profile=$3 nics=$4 posture=$5 editors=${6:-20}
variant=${7:-base} spokes=${8:-0}
out="$run/out/$label"
pg="$run/pg-$label"
port=55943
mkdir -p "$out"
export PATH=/opt/homebrew/opt/node@24/bin:/opt/homebrew/opt/postgresql@17/bin:$PATH
b=apps/server/dist/bench
stop() { if [[ -f "$pg/postmaster.pid" ]]; then pg_ctl -D "$pg" -m fast -w stop; fi; }
trap stop EXIT
trap 'exit 130' TERM INT
git rev-parse HEAD > "$out/commit.txt"
initdb -D "$pg" -U postgres --no-locale -A trust > "$out/init.log"
pg_ctl -D "$pg" -l "$out/pg.log" -o "-p $port -h 127.0.0.1 -k $run" -w start
export BENCH_WEB_ROOT="$PWD/apps/web/dist" DATABASE_URL="postgresql://postgres@127.0.0.1:$port/postgres"
if [[ $slots != default ]]; then export NSGFW_PREVIEW_WORKERS=$slots; fi
node "$b/member-setup.mjs" "$profile" "$nics" "$posture" "$variant" "$spokes" > "$out/seed.jsonl"
rc=0
node "$b/member-client.mjs" "$nics" "$editors" > "$out/client.log" 2>&1 || rc=$?
echo "client exit $rc" | tee "$out/client.rc"
grep '"phase":"summary"' "$out/client.log" | tee "$out/summary.json"
pg_ctl -D "$pg" -m fast -w stop
rm -rf "$pg"
