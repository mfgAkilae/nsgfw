#!/usr/bin/env bash
set -euo pipefail
profile=${1:?specify pilot, full or github}
image=${2:?pass the application image, or checkout for the small pilot}
case "$profile" in pilot|full|github) ;; *) exit 2;; esac
dir=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$dir/../../.." && pwd)
source_mount=(--mount "type=bind,src=$dir,dst=/app/apps/server/bench,readonly")
if [[ $image == checkout ]]; then
  [[ $profile == pilot && -f "$repo/apps/server/dist/http.js" && -f "$repo/apps/web/dist/index.html" ]] || exit 2
  image=node:24-bookworm-slim
  source_mount=(--mount "type=bind,src=$repo,dst=/app,readonly")
fi
[[ -z ${DOCKER_HOST:-} && $(docker context inspect --format '{{.Endpoints.docker.Host}}') == unix://* ]] || exit 2
docker image inspect "$image" postgres:17-alpine --format '{{.Id}} {{.Architecture}}'
read -r cpus memory <<< "$(docker info --format '{{.NCPU}} {{.MemTotal}}')"
workload=$profile
seedcpu=2
if [[ $profile == github ]]; then
  [[ $(uname -s) == Linux && ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted && ${ImageOS:-} == ubuntu24 ]] || {
    echo 'GitHub profile requires the hosted ubuntu-24.04 VM'; exit 2;
  }
  available=$(awk '/^MemAvailable:/ {print int($2/1024)}' /proc/meminfo)
  disk=$(df -Pm "$repo" | awk 'END {print $4}')
  printf 'preflight CPUs=%s memoryAvailableMiB=%s freeDiskMiB=%s\n' "$cpus" "$available" "$disk"
  (( cpus == 4 && available >= 10240 && disk >= 4096 )) || { echo 'Insufficient dedicated-runner headroom'; exit 1; }
  # Leave at least 2 GiB for the host. The seed and client/API phases are disjoint.
  budget=$((available - 2048))
  ((budget <= 12288)) || budget=12288
  dbm=$((budget / 3))
  dbcpu=1 dbmem=${dbm}m data=$((dbm*2/3))m
  seedcpu=3 seedmem=$((budget-dbm))m apicpu=2 apimem=$((budget/2))m clientcpu=1 clientmem=$((budget-dbm-budget/2))m
  workload=full
  echo "limits db=$dbcpu/$dbmem pgdata=$data seed=$seedcpu/$seedmem api=$apicpu/$apimem client=$clientcpu/$clientmem pids=160"
elif [[ $profile == full ]]; then
  [[ $(uname -s) == Linux ]] || { echo 'Full profile requires the dedicated Linux runner'; exit 2; }
  ((cpus >= 8 && memory >= 16*1024*1024*1024)) || { echo 'Full envelope requires 8 vCPU and 16 GiB'; exit 1; }
  dbcpu=2 dbmem=4g data=2g seedmem=6g apicpu=2 apimem=4g clientcpu=2 clientmem=3g
else
  ((cpus >= 4 && memory >= 6*1024*1024*1024)) || exit 1
  dbcpu=1 dbmem=768m data=192m seedmem=640m apicpu=1.5 apimem=1280m clientcpu=1 clientmem=768m
fi
group=nsgfw-load-$(date +%s)-$$
network=''
guard=''
metrics=''
started=$SECONDS
lock=/tmp/nsgfw-mac-heavy.lock
owner="pid=$$ task=128 run=$profile"
cleanup() {
  if [[ -n $metrics ]]; then
    kill "$metrics" 2>/dev/null || true
    wait "$metrics" 2>/dev/null || true
    echo "totalElapsedSeconds=$((SECONDS-started))"
    for role in db seed api client; do
      if docker inspect "$group-$role" --format '{{.Name}} status={{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}} start={{.State.StartedAt}} end={{.State.FinishedAt}}' 2>/dev/null; then
        if [[ $role == db || $role == api ]]; then
          docker exec "$group-$role" sh -c 'cat /sys/fs/cgroup/memory.peak /sys/fs/cgroup/memory.events /sys/fs/cgroup/cpu.stat' || true
          docker logs --tail 8 "$group-$role" 2>&1 | cut -c1-600 || true
        fi
      fi
    done
  fi
  if [[ -n $guard ]]; then kill "$guard" 2>/dev/null || true; fi
  if [[ -n $network ]]; then
    docker rm -fv "$group-client" "$group-api" "$group-seed" "$group-db" >/dev/null 2>&1 || true
    docker network rm "$network" >/dev/null
  fi
  if [[ $(cat "$lock/owner" 2>/dev/null || true) == "$owner" ]]; then rm "$lock/owner"; rmdir "$lock"; fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM
host_headroom() {
  local disk free
  disk=$(df -Pk "$repo" | awk 'END {print $4}')
  free=$(memory_pressure -Q | awk '/free percentage/ {gsub(/%/,"",$NF);print $NF}')
  (( disk >= 12*1024*1024 && free >= 40 ))
}
if [[ $(uname -s) == Darwin ]]; then
  host_headroom || { echo 'Host headroom below 12 GiB disk or 40% memory'; exit 1; }
  mkdir "$lock" || { echo 'Mac heavy slot occupied'; exit 1; }
  echo "$owner" > "$lock/owner"
fi
network=$(docker network create --internal "$group")
logging=(--log-driver none)
if [[ $profile == github ]]; then
  logging=(--log-driver local --log-opt max-size=4m --log-opt max-file=1 --log-opt compress=false)
  docker run --rm --pull never --network none --read-only --cpus .25 --pids-limit 16 --memory 32m --memory-swap 32m "${logging[@]}" --entrypoint sh postgres:17-alpine -c 'echo "Bounded logging preflight passed"'
  python3 "$dir/hosted-metrics.py" "$group" &
  metrics=$!
fi
common=(--pull never --read-only --network "$network" --pids-limit 160 "${logging[@]}" --tmpfs /tmp:size=32m)
database=postgresql://postgres@db/previewload
nodeopts=(--entrypoint node -w /app "${source_mount[@]}" -e "DATABASE_URL=$database" -e BENCH_ISOLATED=1)
docker run -d --name "$group-db" --network-alias db "${common[@]}" --cpus "$dbcpu" --memory "$dbmem" --memory-swap "$dbmem" --tmpfs /var/run/postgresql:size=8m --tmpfs "/var/lib/postgresql/data:size=$data" -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=previewload postgres:17-alpine -c shared_preload_libraries=pg_stat_statements -c shared_buffers=32MB >/dev/null
if [[ $(uname -s) == Darwin ]]; then
  vm_free() { docker exec "$group-db" awk '/MemAvailable:/ {print $2}' /proc/meminfo; }
  (( $(vm_free) >= 4*1024*1024 )) || { echo 'Less than 4 GiB VM headroom at start'; exit 1; }
  (
    while sleep 2; do
      if ! host_headroom || (( $(vm_free) < 2*1024*1024 )); then
        echo 'Aborting load due to host or VM headroom' >&2
        docker kill "$group-client" "$group-seed" "$group-api" "$group-db" >/dev/null 2>&1 || true
        kill -TERM "$$"
        exit
      fi
    done
  ) &
  guard=$!
fi
for ((i=0;i<60;i++)); do
  if docker exec "$group-db" pg_isready -h db -d previewload -U postgres >/dev/null; then break; fi
  sleep 1
done
docker exec "$group-db" pg_isready -h db -d previewload -U postgres
docker exec "$group-db" psql -X -U postgres -d previewload -c "create extension pg_stat_statements"
bounded() {
  python3 -c 'import subprocess,sys; sys.exit(subprocess.run(sys.argv[2:],timeout=int(sys.argv[1])).returncode)' "$@"
}
# Sample the exact lifetime memory peak before the job container exits. When the
# whole cgroup is OOM-killed the background sampler retains its last observation.
jobopts=("${nodeopts[@]}")
command=()
if [[ $profile == github ]]; then
  jobopts+=(--entrypoint sh)
  command=(-c 'node "$@"; rc=$?; echo "job=$1 exit=$rc peakBytes=$(cat /sys/fs/cgroup/memory.peak)"; cat /sys/fs/cgroup/memory.events; exit "$rc"' bench)
fi
echo "Starting seed workload=$workload"
bounded 1800 docker run --name "$group-seed" "${common[@]}" --cpus "$seedcpu" --memory "$seedmem" --memory-swap "$seedmem" "${jobopts[@]}" "$image" ${command[@]+"${command[@]}"} apps/server/bench/setup.mjs "$workload"
docker run -d --name "$group-api" --network-alias api "${common[@]}" --cpus "$apicpu" --memory "$apimem" --memory-swap "$apimem" "${nodeopts[@]}" "$image" apps/server/bench/api.mjs >/dev/null
ready=false
for ((i=0;i<60;i++)); do
  if docker exec "$group-api" node -e 'fetch("http://127.0.0.1:8080/api/rule-base").then(r=>process.exit(r.status===401?0:1)).catch(()=>process.exit(1))'; then ready=true; break; fi
  sleep 1
done
[[ $ready == true ]] || { echo 'API did not become ready'; exit 1; }
set +e
bounded 5400 docker run --name "$group-client" "${common[@]}" --cpus "$clientcpu" --memory "$clientmem" --memory-swap "$clientmem" "${jobopts[@]}" "$image" ${command[@]+"${command[@]}"} apps/server/bench/preview.mjs "$workload"
status=$?
set -e
for role in db api client; do
  docker inspect --format '{{.Name}} OOM={{.State.OOMKilled}} status={{.State.Status}} exit={{.State.ExitCode}}' "$group-$role"
done
docker exec "$group-api" sh -c 'cat /sys/fs/cgroup/memory.peak /sys/fs/cgroup/cpu.stat'
exit "$status"
