"""Run one heavy step under the shared Mac lock with disk and memory guards.

Usage: python3 locked.py LABEL SOURCE_DIR COMMAND...
Derived from the #128 boundary runner (fda0d0c5). The run directory is the
parent of this script's directory. A stale lock is not taken over here.
"""
import json, os, signal, subprocess, sys, time
from pathlib import Path

run = Path(__file__).resolve().parent.parent
lock = Path("/private/tmp/nsgfw-mac-heavy.lock")
label, source = sys.argv[1], Path(sys.argv[2]).resolve()
logs = run / "out" / label
logs.mkdir(parents=True, exist_ok=True)

def free():
    s = os.statvfs(run)
    return s.f_bavail * s.f_frsize

def mem():
    text = subprocess.check_output(["memory_pressure", "-Q"], text=True)
    return int(text.split("System-wide memory free percentage: ")[1].split("%")[0])

if free() < 3 * 1024**3 or mem() < 40:
    sys.exit("Insufficient space or memory to start")
lock.mkdir(mode=0o700)
owner = lock / "owner"
marker = f"pid={os.getpid()} task=128 run=preview-slots-{label}\n"
owner.write_text(marker)

def stop(sig, frame):
    raise KeyboardInterrupt

signal.signal(signal.SIGTERM, stop)
p = None
try:
    with (logs / "headroom.jsonl").open("x") as out:
        p = subprocess.Popen(sys.argv[3:], cwd=source, start_new_session=True)
        while True:
            rc = p.poll()
            available, pressure = free(), mem()
            print(json.dumps(dict(time=time.time(), free=available, memoryFreePercent=pressure)), file=out, flush=True)
            if rc is not None:
                sys.exit(rc)
            if available < 1280 * 1024**2 or pressure < 40:
                sys.exit("Critical disk or memory headroom during " + label)
            time.sleep(1)
finally:
    if p is not None and p.poll() is None:
        os.killpg(p.pid, signal.SIGTERM)
        try:
            p.wait(timeout=8)
        except subprocess.TimeoutExpired:
            os.killpg(p.pid, signal.SIGKILL)
            p.wait()
    cluster = run / ("pg-" + label)
    if (cluster / "postmaster.pid").is_file():
        subprocess.run(["/opt/homebrew/opt/postgresql@17/bin/pg_ctl", "-D", str(cluster), "-w", "-m", "fast", "stop"], check=True)
    if owner.read_text() == marker:
        owner.unlink()
        lock.rmdir()
