import datetime
import json
from pathlib import Path
import re
import sys

folder = Path(sys.argv[1])
for role in ("db", "seed", "api", "client"):
    state_path = folder / f"state-{role}.log"
    if not state_path.exists():
        continue
    state, _ = json.JSONDecoder().raw_decode(state_path.read_text())
    path = next(folder.glob(f"metrics-*-{role}.log"), None)
    observations = []
    if path:
        for match in re.finditer(r"^(\d{4}-[^\r\n]+)\n(\d+)\n(\d+)\n([\s\S]*?)(?=^\d{4}-|\Z)", path.read_text(), re.M):
            timestamp, current, peak, stats = match.groups()
            usage = re.search(r"^usage_usec (\d+)", stats, re.M)
            if usage:
                stamp = datetime.datetime.fromisoformat(timestamp.replace("Z", "+00:00"))
                observations.append((stamp.timestamp(), int(peak), int(usage[1])))
    cpu = max(((b[2] - a[2]) / ((b[0] - a[0]) * 1e6)
               for a, b in zip(observations, observations[1:]) if b[0] > a[0]), default=None)
    final_path = folder / (f"final-{role}.log" if role in ("db", "api") else f"{role}.log")
    final = final_path.read_text(encoding="utf-8")
    if role in ("seed", "client"):
        final = final.rpartition("job_exit=")[2]
        final = "\n".join(line.partition(" ")[2] for line in final.splitlines()[1:])
    peak = re.search(r"^(\d+)\r?$", final, re.M)
    def counter(name):
        match = re.search(rf"^{name} (\d+)", final, re.M)
        return int(match[1]) if match else None
    print(json.dumps(dict(role=role, oomKilled=state["OOMKilled"], exit=state["ExitCode"],
                          peakBytes=int(peak[1]) if peak else max((x[1] for x in observations), default=None),
                          peakCpuCoresSampled=cpu, cpuUsec=counter("usage_usec"),
                          throttledUsec=counter("throttled_usec"),
                          oom=counter("oom"), oomKill=counter("oom_kill"))))
