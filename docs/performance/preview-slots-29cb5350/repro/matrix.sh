#!/bin/bash
# Run arms one after another, each under the heavy lock. Lines: LABEL CHECKOUT SLOTS SIZE [IDLE_MS] [REPLICAS] [CLIENT]
# CLIENT "par" selects the parallel-Editor client.
run=$(cd "$(dirname "$0")/.." && pwd)
while read -r label checkout slots size idle replicas client; do
  [[ -z $label || $label == \#* ]] && continue
  [[ $idle == - ]] && idle=""
  start=$(date +%s)
  BENCH_CLIENT="${client:-}" python3 "$run/repro/locked.py" "$label" "$checkout" bash "$run/repro/arm.sh" "$label" "$slots" "$size" "$idle" "${replicas:-1}" > "$run/out/$label.run.log" 2>&1
  echo "$label rc=$? $(( $(date +%s) - start ))s $(grep -ho '"p95":[0-9.]*' "$run/out/$label/client.log" 2>/dev/null)"
done
