#!/bin/bash
# Check a matrix line's SETTINGS column and print one NAME=VALUE per line.
# "-" prints nothing. Only the issue 212 switches are accepted.
set -euo pipefail
[[ $1 == - ]] && exit 0
IFS=, read -ra pairs <<< "$1"
for pair in "${pairs[@]}"; do
  case $pair in
    NSGFW_PREVIEW_DEBOUNCE_MS=[0-9]* | NSGFW_RULE_WRITE_LIMIT=[0-9]* | NSGFW_DATABASE_POOL_SIZE=[0-9]*)
      [[ ${pair#*=} =~ ^[0-9]+$ ]] || { echo "not an integer: $pair"; exit 1; } ;;
    BENCH_RULE_RESPONSE=full | BENCH_RULE_RESPONSE=minimal) ;;
    *) echo "unknown setting: $pair"; exit 1 ;;
  esac
  echo "$pair"
done
