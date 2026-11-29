import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { performance } from "node:perf_hooks";
import { openDatabase, migrate } from "@nsgfw/db";
import { statementTimes, topStatements } from "./statements.mjs";
import { address, session, rule, seed, requireLimits } from "./estate.mjs";
const { fetch, AbortSignal, URL } = globalThis;
const profile = process.argv[2] ?? "smoke";
assert(["smoke", "boundary", "pilot", "full"].includes(profile));
const full = profile === "full";
const external = process.env.BENCH_ISOLATED === "1";
if (full || profile === "pilot") requireLimits();
const zones = full ? 20000 : profile === "smoke" ? 8 : 204;
const editors = full || profile === "pilot" ? 20 : 2,
  waves = full ? 5 : 1;
const sizes = zones >= 201 ? [1, 200, 201] : [1, 3];
const schema = "load_" + randomUUID().replaceAll("-", "");
const url = new URL(process.env.DATABASE_URL);
const root = openDatabase(url.href, "migrate");
if (!external) url.searchParams.set("options", "-c search_path=" + schema);
const db = openDatabase(url.href, "migrate");
let child;
const draftIds = new Set();
try {
  let origin = "http://api:8080";
  if (!external) {
    await root.schema.createSchema(schema).execute();
    await migrate(db);
    await seed(db, zones);
    child = fork(new URL("./api.mjs", import.meta.url), [], {
      env: { ...process.env, DATABASE_URL: url.href },
    });
    const exit = once(child, "exit").then(() => {
      throw Error("API exited during startup");
    });
    [origin] = await Promise.race([once(child, "message"), exit]);
  }
  async function http(cookie, path, body, signal = AbortSignal.timeout(90000)) {
    const res = await fetch(origin + path, {
      method: body ? "PUT" : "GET",
      headers: {
        cookie,
        origin: "https://bench.invalid",
        "content-type": "application/json",
      },
      body: body && JSON.stringify(body),
      signal,
    });
    if (!res.ok)
      throw Error(
        path + " HTTP " + res.status + " " + (await res.text()).slice(0, 320),
      );
    return res.json();
  }
  for (const size of sizes) {
    const samples = [];
    for (let wave = 0; wave < waves; wave++) {
      console.log(
        JSON.stringify({ phase: "preparing wave", size, wave, editors }),
      );
      const clients = [];
      for (let i = 0; i < editors; i++) {
        const id = `e-${size}-${wave}-${i}`;
        const { cookie, principal } = await session(db, id);
        const { token, authorId } = await http(cookie, "/api/rule-base");
        assert.equal(authorId, principal);
        const source = Array.from({ length: size }, (_, j) => "z" + j);
        clients.push({
          id,
          cookie,
          token,
          edit: rule(id, source, ["a" + (zones / 2 - 1)]),
        });
      }
      console.log(
        JSON.stringify({ phase: "starting samples", size, wave, editors }),
      );
      const before = await statementTimes(db);
      const results = await Promise.all(
        clients.map(async ({ id, cookie, token, edit }) => {
          const start = performance.now(),
            signal = AbortSignal.timeout(90000);
          let pending = 0;
          try {
            const { changeSet } = await http(
              cookie,
              "/api/rules/" + id,
              { token, verb: "create", rule: edit },
              signal,
            );
            const editMs = performance.now() - start;
            assert.equal(changeSet.revision, 1);
            assert(!draftIds.has(changeSet.id));
            draftIds.add(changeSet.id);
            for (;;) {
              const view = await http(
                cookie,
                "/api/change-sets/current/preview",
                undefined,
                signal,
              );
              assert.equal(view.setId, changeSet.id);
              assert.equal(view.revision, 1);
              if (view.summary) {
                const ms = performance.now() - start;
                assert(ms <= 90000, "Deadline exceeded");
                assert(view.summary.steps > 0);
                assert.equal(view.summary.status, "ready");
                assert.equal(view.summary.nsgs, size);
                return {
                  id,
                  ms,
                  editMs,
                  pending,
                  cookie,
                  path: "/api/change-sets/" + changeSet.id + "/previews/1",
                };
              }
              pending++;
              await delay(75);
            }
          } catch (error) {
            return {
              id,
              error: error.message,
              timeout: signal.aborted || error.message === "Deadline exceeded",
              pending,
              elapsed: performance.now() - start,
            };
          }
        }),
      );
      console.log(
        JSON.stringify({
          phase: "database",
          size,
          wave,
          top: topStatements(before, await statementTimes(db)),
        }),
      );
      // Artifact reads happen after the entire wave has stopped measuring.
      for (const result of results) {
        if (result.path) {
          const { cookie, path } = result;
          delete result.cookie;
          delete result.path;
          try {
            const { artifact } = await http(cookie, path);
            assert.equal(artifact.status, "ready");
            assert.equal(artifact.edits.at(-1).name, result.id);
            assert.deepEqual(
              artifact.preview.nsgs.map((n) => n.managedNsgId).sort(),
              Array.from({ length: size }, (_, j) => "n" + j).sort(),
            );
            assert(
              artifact.preview.nsgs.every((n) =>
                n.rules.some(
                  (r) =>
                    r.kind === "added" &&
                    r.after?.direction === "outbound" &&
                    r.after.rule.access === "allow" &&
                    r.after.rule.destination.some(
                      (d) => d.replace(/\/32$/, "") === address(zones / 2 - 1),
                    ),
                ),
              ),
            );
            if (size > 200)
              assert(result.pending > 0, "No visible computing state");
          } catch (error) {
            result.error = error.message;
            result.timeout = error.name === "TimeoutError";
          }
        }
        console.log(JSON.stringify({ size, ...result }));
        samples.push(result);
      }
    }
    const times = samples
      .map((s) => (s.error ? Infinity : s.ms))
      .sort((a, b) => a - b);
    const p95 = times[Math.ceil(times.length * 0.95) - 1],
      errors = samples.filter((s) => s.error).length;
    const passed = !errors && p95 <= (size <= 200 ? 2000 : 60000);
    console.log(
      JSON.stringify({
        size,
        samples: times.length,
        timeouts: samples.filter((s) => s.timeout).length,
        p95: Number.isFinite(p95) ? p95 : "unbounded",
        errors,
        passed,
      }),
    );
    if (!passed) process.exitCode = 1;
  }
  if (process.env.BENCH_UI === "1") {
    assert.equal(profile, "boundary");
    await (await import("./progress.mjs")).verifyProgress(origin, db);
  }
} finally {
  if (child?.connected) {
    const done = once(child, "exit");
    child.disconnect();
    await done;
  }
  await db.destroy();
  if (!external)
    await root.schema.dropSchema(schema).ifExists().cascade().execute();
  await root.destroy();
}
