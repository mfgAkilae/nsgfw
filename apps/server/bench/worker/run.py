"""Run the standalone worker benchmark on a local cgroup-v2 Docker engine."""
import argparse
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import tempfile
import time
import uuid


def docker(*args, **options):
    return subprocess.run([*DOCKER, *map(str, args)], timeout=options.pop("timeout", 30),
                          check=options.pop("check", True), **options)


def output(*args):
    return docker(*args, capture_output=True, text=True).stdout.strip()


def available_mib():
    if os.name == "nt":
        command = "(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory"
        return int(subprocess.check_output(["powershell", "-NoProfile", "-Command", command],
                                           text=True, timeout=20).strip()) // 1024
    for line in Path("/proc/meminfo").read_text().splitlines():
        if line.startswith("MemAvailable:"):
            return int(line.split()[1]) // 1024
    raise RuntimeError("Cannot determine host memory headroom")


def acquire_lock():
    if os.name == "nt":
        import msvcrt
        lock = open(Path(tempfile.gettempdir()) / "nsgfw-heavy-test.lock", "a+b")
        lock.seek(0)
        msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
    else:
        import fcntl
        lock = open("/tmp/nsgfw-heavy-test.lock", "a+")
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    return lock


def capture(container):
    names = ("memory.peak", "memory.events", "cpu.stat", "memory.max", "cpu.max", "memory.swap.max")
    raw = output("exec", container, "sh", "-c",
                 "for f in " + " ".join(names) + '; do echo "[$f]"; cat "/sys/fs/cgroup/$f"; done')
    fields = {}
    for part in raw.split("[")[1:]:
        name, contents = part.split("]", 1)
        lines = contents.strip().splitlines()
        fields[name] = (dict((k, int(v)) for k, v in map(str.split, lines))
                        if name in ("memory.events", "cpu.stat") else lines[0])
    return fields


def run(profile, image, out):
    full = profile == "full"
    if "DOCKER_HOST" in os.environ:
        raise RuntimeError("Select the local Docker context without DOCKER_HOST")
    endpoint = output("context", "inspect", "--format", "{{.Endpoints.docker.Host}}")
    if not endpoint.startswith("npipe://" if os.name == "nt" else "unix://"):
        raise RuntimeError("Local Docker Engine required")

    caps = ({"db": (2, 4096), "seed": (2, 6144), "api": (2, 4096), "arm": (1, 2048),
             "worker": (2, 4096), "client": (1, 768)} if full else
            {"db": (1, 768), "seed": (1, 640), "api": (1.5, 1280), "arm": (0.75, 384),
             "worker": (1.5, 1280), "client": (0.75, 384)})
    envelope = sum(caps[role][1] for role in caps if role != "seed")
    reserve = 8192 if full else 4096
    min_disk = (12 if full else 4) * 1024**3
    info = output("info", "--format", "{{.CgroupVersion}} {{.NCPU}} {{.MemTotal}} {{.OSType}}").split()
    if info[0] != "2" or info[3] != "linux" or int(info[1]) < (8 if full else 4):
        raise RuntimeError("Linux Docker Engine with cgroup v2 and sufficient CPUs required")
    images = [output("image", "inspect", ref, "--format", "{{.Id}}")
              for ref in (image, "postgres:17-alpine")]
    group = "nsgfw128-worker-" + uuid.uuid4().hex[:10]
    db_url = "postgresql://postgres@db/workersizing"
    roles = {}
    network = False

    def check_headroom(minimum):
        memory = available_mib()
        free = shutil.disk_usage(out).free
        if os.name == "nt":
            system_drive = os.environ.get("SystemDrive", "C:") + "\\"
            free = min(free, shutil.disk_usage(system_drive).free)
        vm = (int(output("exec", roles["db"], "grep", "MemAvailable", "/proc/meminfo").split()[1]) // 1024
              if "db" in roles else None)
        with (out / "headroom.ndjson").open("a") as stream:
            print(json.dumps({"availableMiB": memory, "vmAvailableMiB": vm, "freeDiskBytes": free, "unixTime": time.time()}), file=stream)
        if min(memory, vm if vm is not None else memory) < minimum or free < min_disk:
            raise RuntimeError("Host headroom fell below the workload floor")

    def launch(role, entry, command=(), *, env=None, mounts=()):
        container = group + "-" + role
        roles[role] = container
        cpu, mem = caps[role]
        settings = ["--pull", "never", "--read-only", "--pids-limit", "160", "--tmpfs", "/tmp:size=32m",
                    "--cpus", cpu, "--memory", f"{mem}m", "--memory-swap", f"{mem}m",
                    "--log-driver", "local", "--log-opt", "max-size=4m", "--log-opt", "max-file=1",
                    "--log-opt", "compress=false", "--network", group, "--network-alias", role]
        for src, dst in mounts:
            settings += ["--mount", f"type=bind,src={src},dst={dst},readonly"]
        for key, value in (env or {}).items():
            settings += ["-e", f"{key}={value}"]
        docker("run", "-d", "--name", container, *settings,
               "--entrypoint", entry, images[0], *command,
               stdout=subprocess.DEVNULL)

    def wait_ready(role, *args):
        for _ in range(60):
            if docker("exec", roles[role], *args, check=False, stdout=subprocess.DEVNULL,
                      stderr=subprocess.DEVNULL, timeout=10).returncode == 0:
                return
            if output("inspect", "--format", "{{.State.Running}}", roles[role]) != "true":
                break
            time.sleep(1)
        raise RuntimeError(role + " did not become ready")

    def job(role, name, *command, timeout):
        with (out / (name + ".log")).open("wb") as log:
            process = subprocess.Popen([*DOCKER, "exec", roles[role], *command], stdout=log,
                                       stderr=subprocess.STDOUT)
            deadline = time.monotonic() + timeout
            try:
                while process.poll() is None:
                    if time.monotonic() >= deadline:
                        raise TimeoutError(name)
                    check_headroom(reserve)
                    try:
                        process.wait(timeout=2)
                    except subprocess.TimeoutExpired:
                        pass
                if process.returncode:
                    raise RuntimeError(f"{name} exited {process.returncode}. See {name}.log")
            finally:
                if process.poll() is None:
                    process.kill()
                    process.wait()

    bench = Path(__file__).resolve().parent.parent
    root = bench.parents[2]
    fixture = root / "packages/azure/test/deployment-fixture.ts"
    mount = (bench, "/app/apps/server/bench")
    base = "/app/apps/server/bench/worker/"
    common = {"BENCH_PROFILE": profile, "BENCH_ISOLATED": "1", "DATABASE_URL": db_url}
    postgres_args = ("psql", "-X", "-U", "postgres", "-d", "workersizing", "-v", "ON_ERROR_STOP=1")

    with acquire_lock():
        check_headroom(envelope + reserve)
        if int(info[2]) < (envelope + reserve) * 1024**2:
            raise RuntimeError("Insufficient Docker VM memory")
        (out / "preflight.json").write_text(json.dumps({
            "profile": profile, "imageIds": images, "docker": info, "capsCpuAndMiB": caps,
            "commit": subprocess.check_output(["git", "-C", str(root), "rev-parse", "HEAD"], text=True).strip(),
        }, indent=2) + "\n")
        try:
            # Validate limits, cgroup layout and logging before allocating the database.
            probe = ("sh", "-ec", 'test -r /sys/fs/cgroup/memory.peak && grep MemAvailable /proc/meminfo')
            vm = docker("run", "--rm", "--pull", "never", "--network", "none", "--read-only",
                        "--cpus", ".25", "--memory", "32m", "--memory-swap", "32m", "--pids-limit", "16",
                        "--log-driver", "local", "--log-opt", "max-size=4m", "--log-opt", "max-file=1",
                        "--log-opt", "compress=false", "--entrypoint", probe[0], images[1], *probe[1:],
                        capture_output=True, text=True).stdout
            if int(vm.split()[1]) // 1024 < envelope + reserve:
                raise RuntimeError("Insufficient available Docker VM memory")
            docker("network", "create", "--internal", group, stdout=subprocess.DEVNULL)
            network = True
            # Docker runs the PostgreSQL entry point as root, then drops privileges.
            container = roles["db"] = group + "-db"
            mem = caps["db"][1]
            docker("run", "-d", "--name", container, "--pull", "never", "--read-only", "--network", group,
                   "--network-alias", "db", "--cpus", caps["db"][0], "--memory", f"{mem}m",
                   "--memory-swap", f"{mem}m", "--pids-limit", "160", "--log-driver", "local",
                   "--log-opt", "max-size=4m", "--log-opt", "max-file=1", "--log-opt", "compress=false",
                   "--tmpfs", "/tmp:size=32m", "--tmpfs", "/var/run/postgresql:size=8m", "--tmpfs",
                   "/var/lib/postgresql/data:size=" + ("2g" if full else "192m"),
                   "-e", "POSTGRES_HOST_AUTH_METHOD=trust", "-e", "POSTGRES_DB=workersizing", images[1],
                   "-c", "shared_buffers=32MB", stdout=subprocess.DEVNULL)
            wait_ready("db", "pg_isready", "-h", "db", "-U", "postgres", "-d", "workersizing")
            launch("seed", "sleep", ("infinity",), env=common, mounts=(mount,))
            job("seed", "migrate", "node", "apps/server/dist/index.js", "--role", "migrate", timeout=120)
            job("seed", "seed", "node", base + "seed.mjs", timeout=1200)
            (out / "seed-cgroup.json").write_text(json.dumps(capture(roles["seed"]), indent=2) + "\n")
            docker("rm", "-f", roles["seed"], stdout=subprocess.DEVNULL)
            del roles["seed"]
            with (out / "grants.log").open("wb") as grants:
                def sql(*args, source=None):
                    docker("exec", "-i", roles["db"], *postgres_args, *args,
                           input=source, stdout=grants, stderr=subprocess.STDOUT)

                for script, args in [
                    ("test-image-roles.sql", []),
                    ("grant-audit-runtime.sql", ["-v", "runtime_role=nsgfw_api"]),
                    ("grant-audit-runtime.sql", ["-v", "runtime_role=nsgfw_runtime", "-v", "audit_worker=true", "-v", "bearer_api=false"]),
                    ("grant-drift-runtime.sql", ["-v", "runtime_role=nsgfw_api"]),
                    ("grant-drift-runtime.sql", ["-v", "runtime_role=nsgfw_runtime", "-v", "drift_worker=true"]),
                    ("grant-pgboss-runtime.sql", ["-v", "runtime_role=nsgfw_runtime"]),
                ]:
                    source = (root / "scripts" / script).read_text()
                    if script == "test-image-roles.sql":
                        for included in ("grant-serving-roles.sql", "verify-split-roles.sql"):
                            source = source.replace("\\ir " + included, (root / "scripts" / included).read_text())
                    sql(*args, source=source.encode())
            launch("arm", "node", (base + "provider.mjs",), env=common,
                   mounts=(mount, (fixture, "/app/deployment-fixture.ts")))
            launch("api", "node", (base + "api.mjs",), env={**common, "DATABASE_URL": db_url.replace("postgres@", "nsgfw_api@")}, mounts=(mount,))
            launch("client", "sleep", ("infinity",), env=common, mounts=(mount,))
            for role, url, status in [("arm", "http://arm:8080/bench/evidence", 200), ("api", "http://api:8080/api/rule-base", 401)]:
                wait_ready(role, "node", "-e", f'fetch("{url}").then(r=>process.exit(r.status==={status}?0:1)).catch(()=>process.exit(1))')
            job("client", "publication", "node", base + "client.mjs", "publish", timeout=900)
            (out / "before-worker.json").write_text(json.dumps({
                role: capture(container) for role, container in roles.items()
            }, indent=2) + "\n")
            worker_started = time.monotonic()
            launch("worker", "node", (base + "runtime.mjs", "--role", "worker"),
                   env={**common, "DATABASE_URL": db_url.replace("postgres@", "nsgfw_runtime@"),
                        "ENTRA_TENANT_ID": "fc75f57b-7db8-42cb-8a6e-000000000001",
                        "ENTRA_CLIENT_ID": "fc75f57b-7db8-42cb-8a6e-000000000003",
                        "ENTRA_MANAGED_IDENTITY_CLIENT_ID": "fc75f57b-7db8-42cb-8a6e-000000000003"}, mounts=(mount,))
            wait_ready("worker", "node", "-e", 'fetch("http://127.0.0.1:8081/readyz").then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))')
            job("client", "terminal", "node", base + "client.mjs", "verify", timeout=7260 if full else 200)
            (out / "worker-window.json").write_text(json.dumps({
                "launchThroughVerificationSeconds": time.monotonic() - worker_started,
            }) + "\n")
        finally:
            resources = {}
            for role, container in roles.items():
                state = docker("inspect", "--format", "{{json .State}}", container, check=False,
                               capture_output=True, text=True)
                if state.returncode:
                    continue
                state = json.loads(state.stdout)
                resources[role] = {key: state[key] for key in ("OOMKilled", "Running", "ExitCode")}
                if state["Running"]:
                    try:
                        resources[role].update(capture(container))
                    except (subprocess.SubprocessError, ValueError) as error:
                        resources[role]["captureError"] = str(error)
                with (out / (role + ".container.log")).open("wb") as log:
                    docker("logs", container, stdout=log, stderr=subprocess.STDOUT, check=False)
            (out / "resources.json").write_text(json.dumps(resources, indent=2) + "\n")
            try:
                if resources:
                    docker("rm", "-fv", *(roles[role] for role in resources), capture_output=True)
            finally:
                if network:
                    docker("network", "rm", group, capture_output=True)
        resources["seed"] = json.loads((out / "seed-cgroup.json").read_text())
        for role in caps:
            metrics = resources[role]
            if "memory.events" not in metrics or "cpu.stat" not in metrics or "memory.peak" not in metrics:
                raise RuntimeError(role + " is missing cgroup metrics")
            if metrics.get("OOMKilled") or any(metrics["memory.events"][key] for key in ("oom", "oom_kill")):
                raise RuntimeError(role + " recorded an OOM event")
        (out / "passed").touch()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("profile", choices=["pilot", "full"])
    parser.add_argument("image")
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--sudo-docker", action="store_true")
    args = parser.parse_args()
    DOCKER = ["sudo", "-n", "docker"] if args.sudo_docker else ["docker"]
    out = args.output.resolve()
    out.mkdir()
    def terminate(_signal, _frame):
        raise KeyboardInterrupt("Interrupted")

    signal.signal(signal.SIGTERM, terminate)
    run(args.profile, args.image, out)
