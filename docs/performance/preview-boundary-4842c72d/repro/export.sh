#!/bin/bash
set -euo pipefail
r=$(cd "$(dirname "$0")" && pwd)
size=$1
case "$size" in 200|201) ;; *) exit 2;; esac
pg="$r/pg-$size"
export PATH=/opt/homebrew/opt/postgresql@17/bin:$PATH
port=55942
trap 'pg_ctl -D "$pg" -m fast -w stop' EXIT
pg_ctl -D "$pg" -l "$r/export-$size-pg.log" -o "-p $port -h 127.0.0.1 -k $r -c shared_preload_libraries=pg_stat_statements" -w start
psql -AtX -v ON_ERROR_STOP=1 "postgresql://postgres@127.0.0.1:$port/postgres" -c "select jsonb_build_object('setId',set_id,'revision',revision,'result',result,'summary',summary)::text from change_set_preview where result->'edits'->-1->>'name' like 'e-$size-0-%' order by set_id" | gzip -n > "$r/$size-persisted.ndjson.gz"
python3 - "$r" "$size" <<'PY'
import gzip, json, sys
from pathlib import Path
root=Path(sys.argv[1]); size=sys.argv[2]
rows=[json.loads(l) for l in gzip.open(root/(size+"-persisted.ndjson.gz"), "rt")]
details=[json.loads(l) for l in (root/(size+"-"+size+"-details.jsonl")).read_text().splitlines()]
assert {r["setId"] for r in rows}=={r["setId"] for r in details}
assert len(rows)==len(details)==20
assert all(r["revision"]==1 and r["summary"]["nsgs"]==int(size) for r in rows)
print("Exported",len(rows),"complete versioned results and summaries")
PY
