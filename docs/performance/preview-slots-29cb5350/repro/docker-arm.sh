#!/bin/bash
# One fresh Full Estate wave with each API process in its own capped Linux
# container. PostgreSQL and the client stay native on the Mac. Usage, from a
# checkout below $HOME (Colima mounts it at the same path):
#   docker-arm.sh LABEL SLOTS SIZE CPUS MEMORY REPLICAS
set -euo pipefail
r=$(cd "$(dirname "$0")" && pwd)
run=$(dirname "$r")
label=$1 slots=$2 size=$3 cpus=$4 memory=$5 replicas=$6
out="$run/out/$label"
pg="$run/pg-$label"
port=55942
mkdir -p "$out"
export PATH=/opt/homebrew/opt/node@24/bin:/opt/homebrew/opt/postgresql@17/bin:$PATH
b=apps/server/dist/bench
names=()
for ((n = 0; n < replicas; n++)); do names+=("nsgfw128-$label-$n"); done
restore() {
  if [[ -d "$out/backup" ]]; then
    cp -R "$out/backup/." .
    (cd "$out/backup" && find . -type f) | while read -r f; do cmp "$out/backup/$f" "$f" || exit 1; done
  fi
}
stop() {
  for name in "${names[@]}"; do docker rm -f "$name" > /dev/null 2>&1 || true; done
  restore
  if [[ -f "$pg/postmaster.pid" ]]; then pg_ctl -D "$pg" -m fast -w stop; fi
  # A failed arm must not leave its cluster behind, or the next initdb fails.
  rm -rf "$pg"
}
trap stop EXIT
trap 'exit 130' TERM INT
git rev-parse HEAD > "$out/commit.txt" 2>/dev/null || cat .measured-commit > "$out/commit.txt"
# Issue 212 candidates arrive through docker-matrix.sh's SETTINGS column.
{ echo "NSGFW_PREVIEW_WORKERS=$slots"; env | grep -E '^(NSGFW_PREVIEW_DEBOUNCE_MS|NSGFW_RULE_WRITE_LIMIT|NSGFW_DATABASE_POOL_SIZE|BENCH_RULE_RESPONSE)=' || true; } | sort > "$out/settings.txt"
initdb -D "$pg" -U postgres --no-locale -A trust > "$out/init.log"
pg_ctl -D "$pg" -l "$out/pg.log" -o "-p $port -h 127.0.0.1 -k $run -c shared_preload_libraries=pg_stat_statements" -w start
# The client uses the seeded public schema, as in arm.sh.
export BENCH_ISOLATED=1 DATABASE_URL="postgresql://postgres@127.0.0.1:$port/postgres"
psql "$DATABASE_URL" -X -q -v ON_ERROR_STOP=1 -c 'create extension pg_stat_statements'
node "$b/setup.mjs" full > "$out/seed.jsonl"
du -sk "$pg" > "$out/disk.txt"
python3 "$r/instrument.py" "$PWD" "$out/backup"
python3 "$r/instrument_warm.py" "$PWD" "$out/backup"
origins=()
for name in "${names[@]}"; do
  docker run -d --name "$name" --cpus "$cpus" --memory "$memory" --memory-swap "$memory" \
    -v "$PWD:$PWD:ro" -w "$PWD" -p 127.0.0.1::8080 \
    -e DATABASE_URL="postgresql://postgres@host.docker.internal:$port/postgres" \
    -e BENCH_WEB_ROOT="$PWD/apps/web/dist" -e WORKER_LOG=/tmp/worker.jsonl -e LOOP_LOG=/tmp/loop.jsonl \
    -e NSGFW_PREVIEW_WORKERS="$slots" \
    -e NSGFW_PREVIEW_DEBOUNCE_MS -e NSGFW_RULE_WRITE_LIMIT -e NSGFW_DATABASE_POOL_SIZE \
    node:24-bookworm-slim node "$b/api.mjs" > /dev/null
  origins+=("http://$(docker port "$name" 8080/tcp | head -1)")
done
for origin in "${origins[@]}"; do
  for i in $(seq 1 120); do curl -s -o /dev/null "$origin/" && break; sleep 0.5; done
done
# Let every slot finish its first warm-up as on a long-running replica.
sleep 15
cg() { docker exec "$1" sh -c 'cat /sys/fs/cgroup/cpu.stat /sys/fs/cgroup/cpu.max /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory.current /sys/fs/cgroup/memory.peak /sys/fs/cgroup/memory.events; nproc; node -p "require(\"os\").availableParallelism()"'; }
for name in "${names[@]}"; do cg "$name" > "$out/$name.cgroup-before.txt"; done
export BENCH_ORIGINS=$(IFS=,; echo "${origins[*]}")
rc=0
node "$b/client-$size-external${BENCH_CLIENT:+-$BENCH_CLIENT}.mjs" full > "$out/client.log" 2>&1 || rc=$?
echo "client exit $rc" | tee "$out/client.rc"
: > "$out/worker.jsonl"
: > "$out/loop.jsonl"
for name in "${names[@]}"; do
  cg "$name" > "$out/$name.cgroup-after.txt"
  docker stop -t 30 "$name" > /dev/null
  # Every container runs the API as pid 1, so summarize.py reads each
  # container's records from its own file.
  docker cp "$name:/tmp/worker.jsonl" - | tar -xO > "$out/$name.worker.jsonl"
  docker cp "$name:/tmp/loop.jsonl" - | tar -xO > "$out/$name.loop.jsonl"
  cat "$out/$name.worker.jsonl" >> "$out/worker.jsonl"
  cat "$out/$name.loop.jsonl" >> "$out/loop.jsonl"
  docker logs "$name" > "$out/$name.log" 2>&1
  grep '"phase":"api process"' "$out/$name.log" >> "$out/client.log" || true
  docker inspect "$name" --format '{{json .HostConfig.NanoCpus}} {{json .HostConfig.Memory}} {{json .State.OOMKilled}} {{.State.ExitCode}}' > "$out/$name.inspect.txt"
  docker rm "$name" > /dev/null
done
restore
node "$b/details.mjs" "$size" 20 > "$out/details.jsonl"
node "$b/verify.mjs" "$out/client.log" > "$out/oracle.jsonl"
psql -AtX -v ON_ERROR_STOP=1 "$DATABASE_URL" -c "select jsonb_build_object('setId',set_id,'revision',revision,'result',result,'summary',summary)::text from change_set_preview where result->'edits'->-1->>'name' like 'e-$size-0-%' order by set_id" | gzip -n > "$out/persisted.ndjson.gz"
psql -AtX -v ON_ERROR_STOP=1 "$DATABASE_URL" -c "select jsonb_build_object('setId',\"setId\",'timestamp',\"timestamp\",'id',id)::text from audit_entry where action='createRule' order by id" > "$out/audit.jsonl"
psql -AtX -v ON_ERROR_STOP=1 "$DATABASE_URL" -c "select jsonb_build_object('query',left(query,160),'calls',calls,'totalMs',round(total_exec_time::numeric,1),'rows',rows)::text from pg_stat_statements order by total_exec_time desc limit 25" > "$out/statements.jsonl"
du -sk "$pg" >> "$out/disk.txt"
pg_ctl -D "$pg" -m fast -w stop
rm -rf "$pg"
