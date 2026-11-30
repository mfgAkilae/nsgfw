"""Build both exact Git trees with a preloaded local pnpm store, offline."""
import io
import json
import msvcrt
from pathlib import Path
import subprocess as sp
import sys
import tempfile
import zipfile

base = "1da9b876154a27f01db12123e08e5604b0c19fe2"
geometry = "bbdcfd95b0a70936986c54c81d81a493e9865b5b"
expected = "afccb3c71d3e1ba4e2a7c073f3cfe2a2efe3ef2b"
root = Path(sys.argv[1]).resolve()
docker = ["docker", "--context", "desktop-linux"]

def value(*args):
    return sp.check_output(args, text=True).strip()

tree = value("git", "merge-tree", "--write-tree", base, geometry)
assert tree == expected
merge = value("git", "commit-tree", tree, "-p", base, "-p", geometry, "-m",
              "Local geometry sizing merge for #128")
metadata = {"base": base, "geometry": geometry, "merge": merge, "tree": tree}
donor = "nsgfw:128-windows-api-snapshot-test"
runtime = "node:24-bookworm-slim"
metadata["storeDonor"] = value(*docker, "image", "inspect", donor, "-f", "{{.Id}}")
metadata["nodeBase"] = value(*docker, "image", "inspect", runtime, "-f", "{{.Id}}")
with open(Path(tempfile.gettempdir()) / "nsgfw-heavy-test.lock", "a+b") as lock:
    lock.seek(0)
    msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
    for arm, revision in (("A", base), ("B", merge)):
        source = root / ("source-" + arm)
        source.mkdir(exist_ok=True)
        with zipfile.ZipFile(io.BytesIO(sp.check_output(
            ["git", "archive", "--format=zip", revision]))) as archive:
            archived = {i.filename for i in archive.infolist() if not i.is_dir()}
            existing = {p.relative_to(source).as_posix() for p in source.rglob("*") if p.is_file()}
            assert existing <= archived, "Unexpected inputs in build context"
            archive.extractall(source)
            assert all((source/n).read_bytes()==archive.read(n) for n in archived)
        # Keep the donor's installed dependency layout. Remove all workspace
        # source and build outputs in this disposable layer, before restoring
        # the exact archived inputs. Use a fresh deploy directory.
        blueprint = (source / "Dockerfile").read_text()
        recipe = (f"FROM {donor} AS build\nWORKDIR /workspace\nCOPY . /sizing-input\n"
                  "RUN cmp /workspace/pnpm-lock.yaml /sizing-input/pnpm-lock.yaml && "
                  "find /workspace -mindepth 1 -maxdepth 1 ! -name node_modules ! -name apps ! -name packages -exec rm -rf -- {} + && "
                  "for dir in /workspace/apps/* /workspace/packages/*; do "
                  "find \"$dir\" -mindepth 1 -maxdepth 1 ! -name node_modules -exec rm -rf -- {} + || exit 1; done && "
                  "cp -a /sizing-input/. /workspace/\n"
                  + blueprint.split("COPY . .\n", 1)[1].replace("/runtime/apps/server","/sizing-runtime/apps/server"))
        buildfile = root / ("Dockerfile." + arm)
        buildfile.write_text(recipe, newline="\n")
        source_tree = value("git", "rev-parse", revision + "^{tree}")
        tag = "nsgfw:128-wgs-afccb3c7-" + arm.lower()
        with (root / ("build-" + arm + ".log")).open("wb") as out:
            sp.run([*docker, "build", "--network=none", "--pull=false",
                    "--label", "nsgfw.source-tree=" + source_tree, "--label",
                    "org.opencontainers.image.revision=" + revision,
                    "-f", str(buildfile), "-t", tag, str(source)], check=True,
                   stdout=out, stderr=sp.STDOUT)
        metadata[arm] = {"tree": source_tree, "tag": tag,
                         "image": value(*docker, "image", "inspect", tag, "-f", "{{.Id}}")}
        harness = root / ("arm-"+arm) / "harness/apps/server/bench"
        smoke = """
import assert from "node:assert/strict";
import { loadPreviewSource } from "@nsgfw/db";
assert.equal(typeof loadPreviewSource, "function");
assert.equal(typeof process.threadCpuUsage, "function");
await import("../dist/preview-pool.js");
await assert.rejects(import("../dist/preview-worker.js"), /Missing Preview worker configuration/);
"""
        sp.run([*docker,"run","--rm","--pull","never","--network","none","--cpus","1",
                "--memory","512m","--memory-swap","512m","--mount",
                f"type=bind,src={harness},dst=/app/apps/server/bench,readonly",
                "-w","/app/apps/server/bench","--entrypoint","node",metadata[arm]["image"],
                "--import","./instrument.mjs","--input-type=module","-e",smoke],check=True)
        (root / "provenance.json").write_text(json.dumps(metadata, indent=2))
