"""Derive the parallel-Editor client from the replicas client.

Usage: prepare-par.py SOURCE OUTPUT
SOURCE is client-SIZE-replicas.mjs or client-SIZE-external.mjs. Each Editor runs
its PUT and Preview polls in its own worker thread (editor.mjs), like its own
browser. Setup, idle wait, replicas, the artifact checks and the p95 verdict
stay in the parent and are unchanged."""
import shutil, sys
from pathlib import Path

source, output = Path(sys.argv[1]), Path(sys.argv[2])
s = source.read_text()

def rep(old, new):
    global s
    assert s.count(old) == 1, old
    s = s.replace(old, new)

rep('import { fork } from "node:child_process";\n',
    'import { fork } from "node:child_process";\nimport { Worker } from "node:worker_threads";\n')
head = "      const results = await Promise.all(\n        clients.map(async ({ id, cookie, token, edit }) => {"
tail = "      console.log(\n        JSON.stringify({\n          phase: \"database\","
i, j = s.index(head), s.index(tail)
assert s.count(head) == 1 and i < j
s = s[:i] + """      const go = new SharedArrayBuffer(4);
      const threads = clients.map(({ id, cookie, token, edit }) => {
        const w = new Worker(new URL("./editor.mjs", import.meta.url), {
          workerData: { id, cookie, token, edit, origin: originOf.get(cookie), size, go },
        });
        const ready = once(w, "message");
        const done = ready.then(() => once(w, "message")).then(([r]) => r);
        return { w, ready, done };
      });
      await Promise.all(threads.map((t) => t.ready));
      console.log(JSON.stringify({ phase: "editor threads ready", editors: threads.length, wall: Date.now() }));
      Atomics.store(new Int32Array(go), 0, 1);
      Atomics.notify(new Int32Array(go), 0);
      const results = await Promise.all(threads.map((t) => t.done));
      await Promise.all(threads.map((t) => t.w.terminate()));
      for (const r of results)
        if (r.setId) {
          assert(!draftIds.has(r.setId));
          draftIds.add(r.setId);
        }
""" + s[j:]
output.write_text(s)
shutil.copy(Path(__file__).with_name("editor.mjs"), output.with_name("editor.mjs"))
