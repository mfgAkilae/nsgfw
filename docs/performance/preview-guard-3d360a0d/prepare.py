"""Prepare the historical runner with a shared statement collector and one case."""

import argparse
from pathlib import Path
import subprocess
import sys

directory = Path(__file__).resolve().parent
parser = argparse.ArgumentParser()
parser.add_argument("destination", type=Path)
parser.add_argument("mode", choices=("probe", "wave"))
args = parser.parse_args()
benchmark = directory.parent / "preview-windows-cd41f5e2"
cmd = [sys.executable, str(benchmark / "prepare.py"), str(args.destination)]
if args.mode == "probe":
    cmd.append("--warm-only")
subprocess.run(cmd, check=True)
bench = args.destination / "harness/apps/server/bench"
(bench / "statements.mjs").write_bytes((directory / "statements.mjs").read_bytes())

def replace(path, original, replacement):
    source = path.read_text(encoding="utf8")
    if source.count(original) != 1:
        raise ValueError(original)
    path.write_text(source.replace(original, replacement), encoding="utf8", newline="\n")

if args.mode == "wave":
    replace(
        bench / "preview.mjs",
        "const sizes = zones >= 201 ? [1, 200, 201] : [1, 3];",
        "const sizes = [1];",
    )
else:
    probe = bench / "warm-follow-up.mjs"
    replace(probe, 'import { statementTimes }', 'import { statementTimes, topStatements }')
    replace(
        probe,
        "  const cold = await load();",
        "  const coldStart = performance.now();\n"
        "  const cold = await load();\n"
        "  const coldWallMs = performance.now() - coldStart;",
    )
    replace(
        probe,
        "  const warm = await load();",
        "  const warmStart = performance.now();\n"
        "  const warm = await load();\n"
        "  const warmWallMs = performance.now() - warmStart;",
    )
    replace(
        probe,
        "  console.log(JSON.stringify(result));",
        "  console.log(JSON.stringify(result));\n"
        '  console.log(JSON.stringify({ phase: "statement costs", coldWallMs, warmWallMs,\n'
        "    cold: topStatements(initial, coldStats), warm: topStatements(coldStats, warmStats) }));",
    )