#!/bin/bash
# Run capped container arms one after another, each under the heavy lock.
# Usage: docker-matrix.sh CHECKOUT < lines
# Lines: LABEL SLOTS SIZE CPUS MEMORY REPLICAS [CLIENT] [SETTINGS]
# CLIENT "par" selects the parallel-Editor client. SETTINGS as in matrix.sh.
run=$(cd "$(dirname "$0")/.." && pwd)
checkout=$1
while read -r label slots size cpus memory replicas client settings; do
  [[ -z $label || $label == \#* ]] && continue
  [[ $client == - ]] && client=""
  extra=$(bash "$run/repro/settings.sh" "${settings:--}") || { echo "$label skipped: $extra"; continue; }
  start=$(date +%s)
  # shellcheck disable=SC2086 # One NAME=VALUE word per switch.
  env $extra BENCH_CLIENT="${client:-}" python3 "$run/repro/locked.py" "$label" "$checkout" bash "$run/repro/docker-arm.sh" "$label" "$slots" "$size" "$cpus" "$memory" "$replicas" > "$run/out/$label.run.log" 2>&1
  echo "$label rc=$? $(( $(date +%s) - start ))s $(grep -ho '"p95":[0-9.]*' "$run/out/$label/client.log" 2>/dev/null)"
done
