"""Check that one real REST/PostgreSQL wave produces 20 verified artifacts."""
import json
from pathlib import Path
import sys

rows = []
for line in Path(sys.argv[1]).read_text(encoding="utf-8").splitlines():
    _, _, payload = line.partition(" ")
    if payload.startswith("{"):
        rows.append(json.loads(payload))

samples = [row for row in rows if row.get("size") == 1 and "id" in row]
assert len(samples) == 20
assert len({row["id"] for row in samples}) == 20
assert sum(row.get("phase") == "database" for row in rows) == 1

failures = [row for row in samples if "error" in row]
print(f"{len(samples) - len(failures)}/20 verified Preview artifacts")
if failures:
    print(f"{len(failures)} failed samples")
    sys.exit(1)
