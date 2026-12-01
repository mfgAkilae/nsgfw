#!/bin/bash
# Run arms one after another, each under the heavy lock. Lines: LABEL CHECKOUT SLOTS SIZE [IDLE_MS] [REPLICAS] [CLIENT] [SETTINGS]
# CLIENT "par" selects the parallel-Editor client. SETTINGS is "-" or a
# comma-separated list of the issue 212 switches, for example
# NSGFW_PREVIEW_DEBOUNCE_MS=150,BENCH_RULE_RESPONSE=minimal (see settings.sh).
run=$(cd "$(dirname "$0")/.." && pwd)
while read -r label checkout slots size idle replicas client settings; do
  [[ -z $label || $label == \#* ]] && continue
  [[ $idle == - ]] && idle=""
  [[ $client == - ]] && client=""
  extra=$(bash "$run/repro/settings.sh" "${settings:--}") || { echo "$label skipped: $extra"; continue; }
  start=$(date +%s)
  # shellcheck disable=SC2086 # One NAME=VALUE word per switch.
  env $extra BENCH_CLIENT="${client:-}" python3 "$run/repro/locked.py" "$label" "$checkout" bash "$run/repro/arm.sh" "$label" "$slots" "$size" "$idle" "${replicas:-1}" > "$run/out/$label.run.log" 2>&1
  echo "$label rc=$? $(( $(date +%s) - start ))s $(grep -ho '"p95":[0-9.]*' "$run/out/$label/client.log" 2>/dev/null)"
done
