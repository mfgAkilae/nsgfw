import collections
import json
import math
import re
from pathlib import Path
import sys

folder = Path(sys.argv[1])
samples = collections.defaultdict(list)
summaries = {}
db_waves = collections.Counter()
for line in (folder / "client.log").read_text(encoding="utf-8").splitlines():
    _, _, body = line.partition(" ")
    if body.startswith("{"):
        row = json.loads(body)
        if "id" in row and "size" in row:
            samples[row["size"]].append(row)
        elif "passed" in row:
            summaries[row["size"]] = row
        elif row.get("phase") == "database":
            db_waves[row["size"]] += 1

seen = set()
for size, rows in sorted(samples.items()):
    for row in rows:
        assert row["id"] not in seen
        seen.add(row["id"])
    times = sorted(float("inf") if "error" in row else row["ms"] for row in rows)
    def rank(p):
        value = times[math.ceil(len(times) * p) - 1]
        return value if math.isfinite(value) else "unbounded"
    errors = collections.Counter(row["error"] for row in rows if "error" in row)
    successes = [value for value in times if math.isfinite(value)]
    http_status = collections.Counter()
    for error, count in errors.items():
        match = re.search(r" HTTP (\d{3})", error)
        if match:
            http_status[match[1]] += count
    summary = summaries.get(size)
    if summary:
        assert (summary["samples"], summary["p95"], summary["errors"]) == (
            len(rows), rank(.95), sum(errors.values()))
    print(json.dumps(dict(nsgs=size, samples=len(rows), databaseWaves=db_waves[size],
                          verified=len(rows) - sum(errors.values()), p50=rank(.5), p95=rank(.95),
                          pending=sum(row["pending"] > 0 for row in rows),
                          timeouts=sum(row.get("timeout", False) for row in rows),
                          successP50=successes[math.ceil(len(successes) * .5) - 1] if successes else None,
                          successP95=successes[math.ceil(len(successes) * .95) - 1] if successes else None,
                          httpStatus=http_status, errors=errors, acceptance=summary and summary["passed"])))
