#!/bin/bash
# Run capped container arms one after another, each under the heavy lock.
# Usage: docker-matrix.sh CHECKOUT < lines
# Lines: LABEL SLOTS SIZE CPUS MEMORY REPLICAS [CLIENT]
# CLIENT "par" selects the parallel-Editor client.
run=$(cd "$(dirname "$0")/.." && pwd)
checkout=$1
while read -r label slots size cpus memory replicas client; do
  [[ -z $label || $label == \#* ]] && continue
  start=$(date +%s)
  BENCH_CLIENT="${client:-}" python3 "$run/repro/locked.py" "$label" "$checkout" bash "$run/repro/docker-arm.sh" "$label" "$slots" "$size" "$cpus" "$memory" "$replicas" > "$run/out/$label.run.log" 2>&1
  echo "$label rc=$? $(( $(date +%s) - start ))s $(grep -ho '"p95":[0-9.]*' "$run/out/$label/client.log" 2>/dev/null)"
done
