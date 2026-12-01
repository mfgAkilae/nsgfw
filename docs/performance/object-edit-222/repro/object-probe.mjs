// Issue 222 single-Editor probe: ROUNDS times, a fresh Editor creates one
// Rule, then another fresh Editor sends the two object edits of the 209
// wave (blue without the tier, green with it). Each round waits for both
// Previews, so the PUTs run on an idle API with warm code.
// Usage: node object-probe.mjs NICS [ROUNDS]; DATABASE_URL holds a database
// that member-setup.mjs seeded with the same NICS.
/* global fetch */
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { openDatabase } from "@nsgfw/db";
import { rule, session } from "./estate.mjs";
import { memberObjects } from "./member-estate.mjs";

const { URL } = globalThis;
const nics = Number(process.argv[2]);
const rounds = Number(process.argv[3] ?? 10);
assert(nics > 0 && rounds > 0);
const db = openDatabase(process.env.DATABASE_URL, "migrate");
const child = fork(new URL("./api.mjs", import.meta.url), [], {
  env: process.env,
});
const exit = once(child, "exit").then(() => {
  throw Error("API exited during startup");
});
try {
  const [origin] = await Promise.race([once(child, "message"), exit]);
  const { blue, green } = memberObjects(nics, true);
  const objects = [blue, green].map((o) => ({
    ...o,
    workloads: o.workloads.map((w) => w.id),
  }));
  async function editor(id) {
    const { cookie } = await session(db, id);
    async function http(path, body) {
      const started = performance.now();
      const res = await fetch(origin + path, {
        method: body ? "PUT" : "GET",
        headers: {
          cookie,
          origin: "https://bench.invalid",
          "content-type": "application/json",
        },
        body: body && JSON.stringify(body),
      });
      const text = await res.text();
      assert(res.ok, path + " HTTP " + res.status + " " + text.slice(0, 320));
      return { ms: performance.now() - started, body: JSON.parse(text) };
    }
    let { token } = (await http("/api/rule-base")).body;
    return {
      async put(path, edit) {
        const r = await http(path, { token, ...edit });
        token = r.body.token;
        return r;
      },
      async ready(revision) {
        for (;;) {
          const { body } = await http("/api/change-sets/current/preview");
          if (body.revision === revision && body.summary) return;
          await delay(200);
        }
      },
    };
  }
  await delay(Number(process.env.BENCH_IDLE_MS ?? 15000));
  const samples = { rule: [], blue: [], green: [] };
  for (let i = 0; i < rounds; i++) {
    const a = await editor(`p-rule-${i}`);
    const created = await a.put("/api/rules/probe-" + i, {
      verb: "create",
      rule: rule("probe-" + i, ["green"], ["blue"]),
    });
    samples.rule.push(created.ms);
    await a.ready(1);
    const b = await editor(`p-object-${i}`);
    for (const object of objects) {
      const edited = await b.put("/api/objects/addresses/" + object.id, {
        verb: "edit",
        object,
      });
      samples[object.id].push(edited.ms);
    }
    await b.ready(2);
    console.log(
      JSON.stringify({
        phase: "round",
        round: i,
        ruleMs: samples.rule[i],
        blueMs: samples.blue[i],
        greenMs: samples.green[i],
      }),
    );
  }
  const stats = (values) => {
    const sorted = [...values].sort((x, y) => x - y);
    const rank = (p) =>
      sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];
    return { p50Ms: rank(0.5), p95Ms: rank(0.95), maxMs: sorted.at(-1) };
  };
  console.log(
    JSON.stringify({
      phase: "summary",
      nics,
      rounds,
      rule: stats(samples.rule),
      blue: stats(samples.blue),
      green: stats(samples.green),
    }),
  );
} finally {
  if (child.connected) {
    const done = once(child, "exit");
    child.disconnect();
    await done;
  }
  await db.destroy();
}
