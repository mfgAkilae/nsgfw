import argparse
from pathlib import Path
import subprocess

parser = argparse.ArgumentParser(description="Prepare the bounded Windows Full Estate Preview benchmark")
parser.add_argument("destination", type=Path)
mode = parser.add_mutually_exclusive_group()
mode.add_argument("--two-replicas", action="store_true")
mode.add_argument("--warm-only", action="store_true")
args = parser.parse_args()
dest = args.destination
dest.mkdir()
bench = dest / "harness/apps/server/bench"
bench.mkdir(parents=True)

def extract(revision, path):
    return subprocess.check_output(["git", "show", f"{revision}:{path}"])

def replace_once(source, original, replacement):
    assert source.count(original) == 1, original
    return source.replace(original, replacement)

harness = "6c92c41e2fc41b6e1ece233977fef5ba1d25bac6"
windows = "d62d5302f8e8869c0acd1a681b894787cfd77853"
for module in ("api.mjs", "estate.mjs", "preview.mjs", "progress.mjs"):
    (bench / module).write_bytes(extract(harness, "apps/server/bench/" + module))
(bench / "setup.mjs").write_bytes(extract(windows, "docs/performance/windows-128/setup.mjs"))
(bench / "statements.mjs").write_bytes(extract("1e9ae2a0361604280f8f378ac55cfd0e4ebb0711", "docs/performance/preview-latency/statements.mjs"))
client = bench / "preview.mjs"
source = client.read_bytes()
source = replace_once(source, b"waves = full ? 5 : 1;", b"waves = 1;")
client.write_bytes(source)
runner = extract(windows, "docs/performance/windows-128/run.py").decode()
runner = replace_once(runner, "import json", "import json\nimport msvcrt\nimport tempfile")
runner = replace_once(runner, 'assert not os.environ.get("DOCKER_HOST")', """lock = open(Path(tempfile.gettempdir()) / "nsgfw-heavy-test.lock", "a+b")
lock.seek(0)
msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
assert not os.environ.get("DOCKER_HOST")""")
counter = "/sys/fs/cgroup/cpu.stat"
assert runner.count(counter) == 2
runner = runner.replace(counter, counter + " /sys/fs/cgroup/cpu.max /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory.swap.max")
runner = replace_once(runner, "        for name in created[:]:", """        if group + "-client" in created:
            record("pg-waits", "exec", group + "-db", "psql", "-XAt", "-U", "postgres", "-d", "previewload", "-c",
                   "select statement_timestamp(),state,coalesce(wait_event_type,''),coalesce(wait_event,''),count(*) from pg_stat_activity where datname=current_database() and pid<>pg_backend_pid() group by 1,2,3,4 order by 2,3,4",
                   timeout=15)
        for name in created[:]:""")
runner = replace_once(runner, '        record(role, "logs"', '''        if role == "api":
            record("cleanup", "stop", "-t", "20", name, timeout=25)
        record(role, "logs"''')
runner = replace_once(runner, '"preview.mjs", 5400', '"preview.mjs", 1200')
runner = replace_once(runner, '    start("api",', '    if os.environ.get("BENCH_WARM_PROBE") == "1":\n        if job("probe", "2", "4g", "warm-follow-up.mjs", 60):\n            raise RuntimeError("Snapshot warm follow-up did not pass")\n    start("api",')
if args.warm_only:
    runner = replace_once(
        runner,
        '    if os.environ.get("BENCH_WARM_PROBE") == "1":',
        '    if full:',
    )
    runner = replace_once(
        runner,
        '            raise RuntimeError("Snapshot warm follow-up did not pass")',
        '            raise RuntimeError("Snapshot warm follow-up did not pass")\n        sys.exit(0)',
    )
    runner = replace_once(
        runner,
        'assert profile in ("pilot", "full")',
        'assert profile == "full"',
    )
(bench / "warm-follow-up.mjs").write_bytes(Path(__file__).with_name("warm-follow-up.mjs").read_bytes())
(dest / "run.py").write_text(runner, encoding="utf-8")

if args.two_replicas:
    runner = dest / "run.py"
    source = runner.read_text()
    anchor = '    sys.exit(job("client",'
    assert source.count(anchor) == 1
    source = replace_once(source, anchor, '''    if os.environ.get("BENCH_API_REPLICAS") == "2":
        start("api2", "2", "4g", "--network-alias", "api2", *node,
              "--entrypoint", "node", image, "apps/server/bench/api.mjs")
        ready("api2", "node", "-e", 'fetch("http://127.0.0.1:8080/api/rule-base").then(r=>process.exit(r.status===401?0:1)).catch(()=>process.exit(1))')
    sys.exit(job("client",''')
    source = source.replace('role in ("api", "db")', 'role in ("api", "api2", "db")')
    source = source.replace('if role == "api":', 'if role in ("api", "api2"):')
    anchor = '        "-e", "DATABASE_URL=postgresql://postgres@db/previewload")'
    assert source.count(anchor) == 1
    source = replace_once(source, anchor, '''        "-e", "BENCH_API_REPLICAS=" + os.environ.get("BENCH_API_REPLICAS", "1"),
        "-e", "DATABASE_URL=postgresql://postgres@db/previewload")''')
    runner.write_text(source, encoding="utf-8")

    client = dest / "harness/apps/server/bench/preview.mjs"
    source = client.read_text()
    anchor = '  async function http(cookie, path, body, signal = AbortSignal.timeout(90000)) {'
    assert source.count(anchor) == 1
    source = source.replace(anchor, '  const secondReplica = new Set();\n' + anchor)
    source = source.replace('fetch(origin + path, {', 'fetch((secondReplica.has(cookie) ? "http://api2:8080" : origin) + path, {')
    anchor = '        const { token, authorId } = await http(cookie, "/api/rule-base");'
    assert source.count(anchor) == 1
    source = source.replace(anchor, '        if (process.env.BENCH_API_REPLICAS === "2" && i % 2) secondReplica.add(cookie);\n' + anchor)
    client.write_text(source, encoding="utf-8")

statements = bench / "statements.mjs"
text = statements.read_text(encoding="utf-8")
text = replace_once(
    text,
    '      rank < 3 ||',
    '''      rank < 3 ||
      row.query.startsWith("select d.environment_id,d.resource_id,d.arm_state") ||
      row.query.startsWith("select * from (select d.environment_id,d.resource_id,d.arm_state") ||
      row.query.startsWith("with observed as materialized ( select d.environment_id,d.resource_id,d.arm_state") ||
      row.query.startsWith("with observed as not materialized ( select d.environment_id,d.resource_id,d.arm_state") ||
      row.query.startsWith("with bounds as ( select pg_catalog.pg_snapshot_xmin(") ||
      row.query.startsWith("with tuples as ( select") ||''',
)
statements.write_text(text, encoding="utf-8")
