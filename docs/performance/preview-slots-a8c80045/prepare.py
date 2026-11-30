"""Rebuild the five-slot measurement from the archived two-slot Windows fixture."""
import io
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

control = "cd27ef87a317b15f0e6ebfa39554c968afacc130"
here = Path(__file__).resolve().parent
out = Path(sys.argv[1]).resolve()
with tempfile.TemporaryDirectory() as temp:
    prefix = "docs/performance/"
    paths = [prefix + n for n in [
        "api-sizing-debffecd", "preview-guard-3d360a0d/prepare.py",
        "preview-guard-3d360a0d/statements.mjs", "preview-windows-cd41f5e2/prepare.py",
        "preview-windows-cd41f5e2/warm-follow-up.mjs", "preview-latency/windows-put/stages.mjs",
    ]]
    archive = subprocess.check_output(["git", "archive", "--format=zip", control, *paths])
    with zipfile.ZipFile(io.BytesIO(archive)) as files:
        files.extractall(temp)
    prepare = Path(temp)/prefix/"api-sizing-debffecd/prepare.py"
    subprocess.run([sys.executable, prepare, out], check=True)

runner = out/"runner"
bench = runner/"harness/apps/server/bench"
def patch(path, changes):
    text = path.read_text(encoding="utf8")
    for old, new in changes:
        if text.count(old) != 1:
            raise ValueError(old)
        text = text.replace(old, new)
    path.write_text(text, encoding="utf8", newline="\n")

patch(runner/"host.py", [])
for source, dest in [(here/"sizing-probe.mjs", bench/"sizing-probe.mjs"),
                     (here/"connections.py", runner/"connections.py")]:
    dest.write_text(source.read_text(encoding="utf8"), encoding="utf8", newline="\n")
patch(bench/"api.mjs", [
    ('import { apiCounters } from "./sizing-counters.mjs";',
     'import { apiCounters } from "./sizing-counters.mjs";\nimport { readConfig } from "../dist/config.js";'),
    ('  db,\n', '  db,\n  previewWorkerSlots: readConfig(["--role=api"], process.env).previewWorkerSlots,\n'),
])
patch(runner/"run.py", [
    ("import msvcrt", "import msvcrt\nfrom connections import monitor"),
    ('assert arm in ("baseline", "larger", "api-only", "db-only")\n'
     'api_cpu, db_cpu = {"baseline": ("2","2"), "larger": ("6","4"), "api-only": ("6","2"), "db-only":("2","4")}[arm]',
     'assert arm == "five"\napi_cpu, db_cpu = "6", "4"'),
    ('start("api", api_cpu if full else "1.5", "4g" if full else "1280m",',
     'start("api", api_cpu, "8g", "-e", "NSGFW_PREVIEW_WORKER_SLOTS=5",'),
    ('    sys.exit(job("client",', '''    pg_thread = threading.Thread(target=monitor, args=(group+"-db",stop,output/"connections.ndjson"), daemon=True)
    pg_thread.start()
    sys.exit(job("client",'''),
    ("    stop.set()", '    stop.set()\n    if "pg_thread" in globals():\n        pg_thread.join()'),
])
