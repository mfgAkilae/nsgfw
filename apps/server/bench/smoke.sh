#!/usr/bin/env bash
set -euo pipefail
case ${1:-smoke} in smoke|boundary) ;; *) exit 2;; esac
work=$(mktemp -d /tmp/nsgfw-preview.XXXXXX)
cleanup() {
  pg_ctl -D "$work/db" -m immediate stop >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
initdb -D "$work/db" -U bench -A trust --no-locale >/dev/null
pg_ctl -D "$work/db" -l "$work/postgres.log" -o "-c listen_addresses='' -k $work -c shared_preload_libraries=pg_stat_statements -c shared_buffers=32MB" -w start >/dev/null
cd "$(dirname "$0")/../../.."
psql -X -h "$work" -U bench -d postgres -c "create extension pg_stat_statements" >/dev/null
DATABASE_URL="postgresql://bench@localhost/postgres?host=$work" node apps/server/bench/preview.mjs "${1:-smoke}"
