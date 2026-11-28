#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
docker_cmd=(docker)
if [[ "${SUDO_DOCKER:-0}" = 1 ]]; then docker_cmd=(sudo -n docker); fi
image=${PG_IMAGE:-pgvector/pgvector@sha256:38681dc6eaf55308e2a4c6de392d131652dcfac70e1263e35cd9b5ea3fe39782}
container=$("${docker_cmd[@]}" run -d --network none --shm-size=256m -e POSTGRES_HOST_AUTH_METHOD=trust "$image" -c listen_addresses= -c shared_buffers=128MB -c work_mem=32MB -c max_parallel_workers_per_gather=0 -c jit=off)
trap '"${docker_cmd[@]}" rm -fv "$container" >/dev/null' EXIT
# The entrypoint starts a temporary server for initialization. Wait for the final process.
for _ in {1..90}; do
    if "${docker_cmd[@]}" exec "$container" sh -c 'test "$(cat /proc/1/comm)" = postgres && pg_isready -U postgres' >/dev/null; then break; fi
    sleep 1
done
sql=("${docker_cmd[@]}" exec -i "$container" psql -XqAt -U postgres -v ON_ERROR_STOP=1)
"${sql[@]}" < history.sql
"${sql[@]}" < changes.sql
"${sql[@]}" -c 'VACUUM ANALYZE'
python3 measure.py "${sql[@]}"
