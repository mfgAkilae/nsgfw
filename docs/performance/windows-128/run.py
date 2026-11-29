import json
import os
from pathlib import Path
import subprocess
import sys
import shutil
import threading
import time
import uuid

root = Path(__file__).resolve().parent
profile = sys.argv[1]
assert profile in ("pilot", "full")
full = profile == "full"
image = sys.argv[2]
output = root / (profile + "-" + uuid.uuid4().hex[:8])
output.mkdir()
group = "nsgfw-128-" + output.name
mount = "type=bind,src=" + str(root / "harness/apps/server/bench") + ",dst=/app/apps/server/bench,readonly"
created = []
stop = threading.Event()

def docker(*args, **kwargs):
    return subprocess.run(["docker", "--context", "desktop-linux", *args], **kwargs)

def record(label, *args, **kwargs):
    with (output / (label + ".log")).open("ab") as log:
        return docker(*args, stdout=log, stderr=subprocess.STDOUT, **kwargs)

def sample():
    while not stop.is_set():
        with (output / "headroom.log").open("ab") as log:
            log.write(f"{time.time()} C_free={shutil.disk_usage('C:/').free} E_free={shutil.disk_usage('E:/').free}\n".encode())
            log.flush()
            subprocess.run(["powershell", "-NoProfile", "-Command",
                            "(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory"],
                           stdout=log, stderr=subprocess.STDOUT, timeout=15)
        if group + "-db" in created:
            record("headroom", "exec", group + "-db", "awk",
                   '/^MemAvailable:/ {print "VM_available_KiB=" $2}', "/proc/meminfo", timeout=15)
        for name in created[:]:
            record("metrics-" + name, "exec", name, "sh", "-c",
                   "date -u +%FT%TZ; cat /sys/fs/cgroup/memory.current /sys/fs/cgroup/memory.peak /sys/fs/cgroup/memory.events /sys/fs/cgroup/cpu.stat",
                   timeout=15)
        stop.wait(5)

def ready(role, *command):
    for _ in range(60):
        if record("readiness-" + role, "exec", group + "-" + role, *command, timeout=10).returncode == 0:
            return
        time.sleep(1)
    raise RuntimeError(role + " readiness timed out")

def start(role, cpus, memory, *args):
    name = group + "-" + role
    created.append(name)
    record("launch-" + role, "run", "-d", "--name", name,
           "--pull", "never", "--read-only", "--network", group,
           "--pids-limit", "160", "--log-driver", "local", "--log-opt", "max-size=32m",
           "--log-opt", "max-file=1", "--log-opt", "compress=false", "--tmpfs", "/tmp:size=32m",
           "--cpus", cpus, "--memory", memory, "--memory-swap", memory,
           *args, check=True)

node = ("--mount", mount, "-w", "/app", "-e", "BENCH_ISOLATED=1",
        "-e", "DATABASE_URL=postgresql://postgres@db/previewload")
snapshot = 'cat /sys/fs/cgroup/memory.peak /sys/fs/cgroup/memory.events /sys/fs/cgroup/cpu.stat'
def job(role, cpus, memory, script, timeout):
    start(role, cpus, memory, *node, "--entrypoint", "sh", image, "-c",
          'node "$@"; rc=$?; echo "job_exit=$rc"; ' + snapshot + '; exit "$rc"',
          "bench", "apps/server/bench/" + script, profile)
    result = docker("wait", group + "-" + role, capture_output=True, text=True,
                    timeout=timeout, check=True)
    return int(result.stdout.strip())

assert not os.environ.get("DOCKER_HOST")
record("preflight", "context", "inspect", "desktop-linux", "--format", "{{.Endpoints.docker.Host}}", check=True)
assert "npipe:" in (output / "preflight.log").read_text()
record("preflight", "info", "--format", "{{.OSType}} {{.NCPU}} {{.MemTotal}}", check=True)
os_type, cpus, memory = (output / "preflight.log").read_text().splitlines()[-1].split()
assert os_type == "linux" and int(cpus) >= 8 and int(memory) >= 16 * 1024**3
record("preflight", "image", "inspect", image, "postgres:17-alpine",
       "--format", "{{.Id}} {{.Architecture}} {{json .RepoDigests}}", check=True)
print(output, flush=True)
record("network", "network", "create", "--internal", group, check=True)
sampler = threading.Thread(target=sample, daemon=True)
sampler.start()
try:
    start("db", "2" if full else "1", "4g" if full else "768m", "--network-alias", "db",
          "--tmpfs", "/var/run/postgresql:size=8m",
          "--tmpfs", "/var/lib/postgresql/data:size=" + ("2g" if full else "192m"),
          "-e", "POSTGRES_HOST_AUTH_METHOD=trust", "-e", "POSTGRES_DB=previewload",
          "postgres:17-alpine", "-c", "shared_preload_libraries=pg_stat_statements",
          "-c", "shared_buffers=32MB")
    ready("db", "pg_isready", "-h", "db", "-d", "previewload", "-U", "postgres")
    record("setup-db", "exec", group + "-db", "psql", "-X", "-U", "postgres",
           "-d", "previewload", "-c", "create extension pg_stat_statements", check=True)
    if job("seed", "2", "6g" if full else "640m", "setup.mjs", 1800):
        raise RuntimeError("seed failed")
    start("api", "2" if full else "1.5", "4g" if full else "1280m",
          "--network-alias", "api", *node, "--entrypoint", "node", image,
          "apps/server/bench/api.mjs")
    ready("api", "node", "-e", 'fetch("http://127.0.0.1:8080/api/rule-base").then(r=>process.exit(r.status===401?0:1)).catch(()=>process.exit(1))')
    sys.exit(job("client", "2" if full else "1", "3g" if full else "768m", "preview.mjs", 5400))
finally:
    stop.set()
    sampler.join()
    for name in reversed(created):
        role = name.rsplit("-", 1)[-1]
        record("state-" + role, "inspect", "--format",
               "{{json .State}} {{.HostConfig.NanoCpus}} {{.HostConfig.Memory}} {{json .HostConfig.Tmpfs}}", name)
        if role in ("api", "db"):
            record("final-" + role, "exec", name, "sh", "-c", snapshot)
        record(role, "logs", "--timestamps", name)
        record("cleanup", "rm", "-fv", name)
    record("cleanup", "network", "rm", group)
