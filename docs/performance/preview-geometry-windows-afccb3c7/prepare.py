"""Adapt the pinned Windows runner. All writes go to a new scratch directory."""
import argparse
from pathlib import Path
import shutil
import subprocess
import sys

here = Path(__file__).resolve().parent
parser = argparse.ArgumentParser()
parser.add_argument("destination", type=Path)
args = parser.parse_args()
dest = args.destination.resolve()
subprocess.run([sys.executable, str(here.parent / "preview-guard-3d360a0d" / "prepare.py"),
                str(dest), "wave"], check=True)
bench = dest / "harness/apps/server/bench"
for module in ("instrument.mjs", "reference.mjs", "retention.mjs"):
    shutil.copyfile(here / module, bench / module)

def change(source, old, new):
    if source.count(old) != 1:
        raise ValueError(old)
    return source.replace(old, new)

client = bench / "preview.mjs"
s = client.read_text(encoding="utf8")
s = change(s, "                  editMs,", "                  editMs,\n                  set: changeSet.id,\n                  revision: changeSet.revision,")
client.write_text(s, encoding="utf8", newline="\n")

runner = dest / "run.py"
s = runner.read_text(encoding="utf8")
s = change(s, 'def job(role, cpus, memory, script, timeout):',
           'def job(role, cpus, memory, script, timeout, *, job_image=image, extra=()):')
s = change(s, 'start(role, cpus, memory, *node, "--entrypoint", "sh", image,',
           'start(role, cpus, memory, *node, *extra, "--entrypoint", "sh", job_image,')
s = change(s, '"--network-alias", "api", *node, "--entrypoint", "node", image,',
           '"--network-alias", "api", *node, "--entrypoint", "node", image, "--import", "/app/apps/server/bench/instrument.mjs",')
s = change(s, '    sys.exit(job("client", "2" if full else "1", "3g" if full else "768m", "preview.mjs", 1200))', '''
    api = group + "-api"
    def api_snapshot(label):
        with (output / "snapshots.ndjson").open("a") as sink:
            data = docker("exec", api, "sh", "-c", "cat /sys/fs/cgroup/memory.current; "
                + snapshot + "; grep -E '^Vm(RSS|HWM):' /proc/1/status",
                capture_output=True, text=True, check=True).stdout.splitlines()
            row = {"phase":label, "utc":time.time(), "current":int(data[0]),
                   "peak":int(data[1]), "counters":data[2:]}
            print(json.dumps(row), file=sink, flush=True)
            if (row["peak"] > 3840 * 1024**2 or "oom 0" not in data or "max 0" not in data):
                raise RuntimeError("API memory gate: " + str(row))
    api_snapshot("before-client")
    result = job("client", "2", "3g", "preview.mjs", 240)
    api_snapshot("after-wave-and-REST-artifacts")
    logs = docker("logs", group + "-client", capture_output=True, text=True, check=True).stdout
    summary = [json.loads(x) for x in logs.splitlines() if x.startswith("{")]
    assert any(r.get("samples")==20 and r.get("errors")==0 and r.get("timeouts")==0 for r in summary), "Wave failed"
    assert result in (0, 1)
    probes_ok = 0
    for i, phase in enumerate(("v1-followup", "v2-change", "v2-postttl", "v2-warm")):
        if phase == "v2-change":
            start("reference", "2", "4g", *node, "--entrypoint", "node",
                  os.environ["BENCH_BASE_IMAGE"], "apps/server/bench/reference.mjs")
            ready("reference", "test", "-f", "/tmp/v1-snapshot")
        if phase == "v2-postttl":
            time.sleep(65)
            api_snapshot("idle-over-ttl")
        rc = job("follow"+str(i), "1", "1g", "retention.mjs", 120,
                 extra=("-e", "BENCH_PROBE="+phase))
        api_snapshot(phase)
        if rc:
            (output/"probe-failure.txt").write_text(phase+" exit "+str(rc))
            break
        probes_ok += 1
    record("final-api", "exec", api, "sh", "-c", snapshot, check=True)
    record("cleanup", "stop", "-t", "20", api, timeout=30, check=True)
    record("release-reference","exec",group+"-reference","touch","/tmp/release-reference",check=True)
    assert docker("wait",group+"-reference",capture_output=True,text=True,check=True,timeout=420).stdout.strip()=="0"
    assert probes_ok == 4, "Incomplete retention probe"
    sys.exit(result)''')
s = change(s, 'if role in ("api", "db"):', 'if role == "db" or (role == "api" and not (output / "final-api.log").exists()):')
s = change(s, 'if role == "api":\n            record("cleanup", "stop"',
           'if role == "api" and docker("inspect","-f","{{.State.Running}}", name, capture_output=True,text=True).stdout.strip()=="true":\n            record("cleanup", "stop"')
# Before any extra probe, stop the API if its sampled peak leaves <256 MiB or
# the cgroup hits its limit. Terminating the client releases docker wait promptly.
s = change(s, '        for name in created[:]:', '''        api = group + "-api"
        if api in created:
            live = docker("exec", api, "sh", "-c", "cat /sys/fs/cgroup/memory.peak /sys/fs/cgroup/memory.events",
                          capture_output=True, text=True, timeout=10)
            data = live.stdout.splitlines()
            killed = live.returncode != 0 and docker("inspect", "-f", "{{.State.OOMKilled}}", api,
                         capture_output=True, text=True, timeout=10).stdout.strip()=="true"
            if killed or (live.returncode == 0 and (int(data[0]) > 3840*1024**2 or "oom 0" not in data or "max 0" not in data)):
                (output/"pressure.json").write_text(json.dumps({"utc":time.time(),"read":data}))
                docker("stop", "-t", "1", api, capture_output=True, timeout=10)
                for name in created[:]:
                    if name.endswith("-client") or "-follow" in name:
                        docker("stop", "-t", "1", name, capture_output=True, timeout=10)
                return
        for name in created[:]:''')
runner.write_text(s, encoding="utf8", newline="\n")
