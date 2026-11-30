"""Prepare the two isolated one-wave Windows sizing cases for #198."""
import hashlib, json, shutil, subprocess, sys
from pathlib import Path

here = Path(__file__).resolve().parent
root = Path(sys.argv[1]).resolve()
root.mkdir()
subprocess.run([sys.executable, str(here.parent/"preview-guard-3d360a0d/prepare.py"), str(root/"runner"), "wave"], check=True)
bench = root/"runner/harness/apps/server/bench"
shutil.copyfile(here.parent/"preview-latency/windows-put/stages.mjs", bench/"stages.mjs")
shutil.copyfile(here/"host.py", root/"runner/host.py")
for name in ["sizing-counters.mjs", "sizing-probe.mjs"]:
    (bench/name).write_text((here/name).read_text(encoding="utf8"), encoding="utf8", newline="\n")

def patch(file,replacements):
    source=file.read_text(encoding="utf8")
    for anchor, replacement in replacements:
        assert source.count(anchor)==1,anchor
        source=source.replace(anchor,replacement)
    file.write_text(source,encoding="utf8",newline="\n")

patch(bench/"api.mjs", [
    ('import { openDatabase }', 'import { apiCounters } from "./sizing-counters.mjs";\nimport { sql } from "kysely";\nimport { openDatabase }'),
    ('const url = await app.listen(', '''const settings = (await sql`show statement_timeout`.execute(db)).rows[0];
console.log(JSON.stringify({ settings, apiCounters: apiCounters() }));
app.get("/bench-sizing-counters", async () => apiCounters());
const url = await app.listen(''')])
patch(bench/"preview.mjs",[
    ('import assert', 'import { recordSizing } from "./sizing-counters.mjs";\nimport assert'),
    ('      const results = await Promise.all(', '      await recordSizing(db, origin, "start");\n      const results = await Promise.all('),
    ('      console.log(\n        JSON.stringify({\n          phase: "database"', '      await recordSizing(db, origin, "end");\n      console.log(\n        JSON.stringify({\n          phase: "database"'),
    ('                  editMs,','                  editMs,\n                  setId: changeSet.id,')])
patch(root/"runner/run.py",[
    ('import msvcrt','import msvcrt\nfrom host import sample as sample_host'),
    ('output = root / (profile + "-" + uuid.uuid4().hex[:8])','''arm = sys.argv[3]
assert arm in ("baseline", "larger", "api-only", "db-only")
api_cpu, db_cpu = {"baseline": ("2","2"), "larger": ("6","4"), "api-only": ("6","2"), "db-only":("2","4")}[arm]
output = root.parent / (arm + "-" + uuid.uuid4().hex[:8])'''),
    ('lock = open(Path(tempfile.gettempdir()) / "nsgfw-heavy-test.lock", "a+b")\nlock.seek(0)\nmsvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)', '''lock = open(Path(tempfile.gettempdir()) / "nsgfw-heavy-test.lock", "a+b")
while True:
    lock.seek(0)
    try:
        msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        break
    except OSError:
        time.sleep(3)
with (output/"lock.log").open("w") as log:
    print(time.time(), "acquired", lock.name, file=log)
if docker("ps","--filter","name=nsg190","--format","{{.Names}}",capture_output=True,text=True,check=True).stdout.strip():
    raise RuntimeError("release gate active; relinquishing lock")
'''),
    ('sampler.start()','sampler.start()\nhost_thread = threading.Thread(target=sample_host, args=(stop,output/"windows.ndjson"), daemon=True)\nhost_thread.start()'),
    ('start("db", "2" if full else "1"','start("db", db_cpu if full else "1"'),
    ('start("api", "2" if full else "1.5"','start("api", api_cpu if full else "1.5"'),
    ('"apps/server/bench/api.mjs")','"--import=/app/apps/server/bench/sizing-probe.mjs", "apps/server/bench/api.mjs")'),
    ('    sampler.join()','''    host_thread.join()
    sampler.join()
    record("rss-db", "exec", "--user", "postgres", group+"-db","sh","-c",
        "for s in /proc/[0-9]*/smaps_rollup; do pid=${s%/smaps_rollup}; if [ \"$(cat $pid/comm 2>/dev/null)\" = postgres ]; then awk '/^(Rss|Pss):/ { print }' $s; fi; done")
'''.replace('"$(cat $pid/comm 2>/dev/null)"', '\\"$(cat $pid/comm 2>/dev/null)\\"')),
    ('    record("cleanup", "network", "rm", group)','''    record("cleanup", "network", "rm", group)
    lock.seek(0)
    msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)
    lock.close()
    with (output/"lock.log").open("a") as log:
        print(time.time(), "released", file=log)''')])
hashes={p.name:hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(bench.iterdir()) if p.is_file()}
(root/"harness-hashes.json").write_text(json.dumps(hashes,indent=2))
