"""Sample the four owned cgroups on a GitHub-hosted cgroup-v2 runner."""
import json
from pathlib import Path
import subprocess
import sys
import time

group = sys.argv[1]
started = time.monotonic()
while True:
    for role in ("db", "seed", "api", "client"):
        result = subprocess.run(
            ["docker", "inspect", "--format", "{{.State.Pid}}", f"{group}-{role}"],
            capture_output=True, text=True,
        )
        if result.returncode or not int(result.stdout):
            continue
        try:
            pid = int(result.stdout)
            relative = Path(f"/proc/{pid}/cgroup").read_text().split("0::")[1].strip()
            directory = Path("/sys/fs/cgroup") / relative.lstrip("/")
            metrics = {key: int((directory / key).read_text())
                       for key in ("memory.current", "memory.peak", "pids.current")}
            print(json.dumps({"phase": "resources", "role": role,
                              "elapsedSeconds": round(time.monotonic() - started),
                              **metrics}), flush=True)
        except FileNotFoundError:
            continue  # A completed container can disappear between reads.
    time.sleep(10)
