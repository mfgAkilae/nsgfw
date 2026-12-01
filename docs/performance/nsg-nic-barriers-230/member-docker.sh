#!/bin/bash
# One issue 209 wave (issue 230 variants) on a fresh PostgreSQL 17 container,
# for hosts without a local PostgreSQL such as the Windows developer host.
# From the checkout under test, after `pnpm build` and the 209 prepare.sh:
#   member-docker.sh OUT LABEL PROFILE NICS POSTURE EDITORS VARIANT SPOKES
# Arguments as member-arm.sh of member-steps-209; SLOTS stays the default.
set -euo pipefail
root=$1 label=$2 profile=$3 nics=$4 posture=$5 editors=$6 variant=$7 spokes=$8
out="$root/$label"
name=nsgfw230-wave port=55943
mkdir -p "$out"
b=apps/server/dist/bench
stop() { docker rm -f "$name" > /dev/null 2>&1 || true; }
trap stop EXIT
trap 'exit 130' TERM INT
stop
# A control built from `git archive` has no repository.
{ git rev-parse HEAD 2> /dev/null || echo "${BENCH_COMMIT:-unknown}"; } > "$out/commit.txt"
{ git status --porcelain 2> /dev/null || true; } > "$out/dirty.txt"
docker run -d --name "$name" -e POSTGRES_HOST_AUTH_METHOD=trust \
  -p "127.0.0.1:$port:5432" postgres:17 > "$out/container.txt"
until docker exec "$name" pg_isready -U postgres -h 127.0.0.1 > /dev/null 2>&1; do sleep 1; done
export BENCH_WEB_ROOT="$PWD/apps/web/dist" DATABASE_URL="postgresql://postgres@127.0.0.1:$port/postgres"
node "$b/member-setup.mjs" "$profile" "$nics" "$posture" "$variant" "$spokes" > "$out/seed.jsonl"
rc=0
node "$b/member-client.mjs" "$nics" "$editors" > "$out/client.log" 2>&1 || rc=$?
echo "client exit $rc" | tee "$out/client.rc"
grep '"phase":"summary"' "$out/client.log" | tee "$out/summary.json"
