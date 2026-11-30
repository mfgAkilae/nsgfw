// Run from the candidate's emitted bench directory. The first argument is the base checkout.
import assert from "node:assert/strict";
import { pathToFileURL, URL } from "node:url";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { openDatabase } from "@nsgfw/db";
import { buildAppServer } from "../http.js";
import { session, tenantId } from "./estate.mjs";
const url = process.env.DATABASE_URL;
assert.equal(new URL(url).hostname, "127.0.0.1");
const seedDb = openDatabase(url);
const origin = "https://bench.invalid";
const app = await buildAppServer(process.env.BENCH_WEB_ROOT, {
  db: seedDb,
  origin,
  tenantId,
  identityProvider: {},
  accessContact: "",
});
let claim;
try {
  const { cookie } = await session(seedDb, "profile-edit");
  const workspace = await app.inject({
    url: "/api/rule-base",
    headers: { cookie },
  });
  assert.equal(workspace.statusCode, 200);
  const { token } = workspace.json();
  const { value: old } = await seedDb
    .selectFrom("rule_base_value")
    .select("value")
    .where("kind", "=", "rule")
    .where("id", "=", "r0")
    .executeTakeFirstOrThrow();
  assert.deepEqual(old.source, ["z0", "z1"]);
  const write = await app.inject({
    method: "PUT",
    url: "/api/rules/r0",
    headers: { origin, cookie },
    payload: { token, verb: "edit", rule: { ...old, source: ["z0"] } },
  });
  assert.equal(write.statusCode, 200);
  const { id, revision } = write.json().changeSet;
  assert.equal(revision, 1);
  claim = { set_id: id, revision };
} finally {
  await app.close();
  await seedDb.destroy();
}

const arms = [];
const benchRoot = process.cwd();
try {
  for (const [name, root] of [
    ["base", process.argv[2]],
    ["candidate", benchRoot],
  ]) {
    const mod = (rel) => import(pathToFileURL(join(root, rel)));
    const { openDatabase, createPreviewLoader, materializePreview } = await mod(
      "packages/db/dist/index.js",
    );
    const { computeDraftPreview } = await mod("packages/engine/dist/index.js");
    const { previewPolicyComparison } = await mod(
      "apps/server/dist/preview-policy-comparison.js",
    );
    const db = openDatabase(url);
    const input = await createPreviewLoader(db)(claim);
    assert.equal(input.rules.length, 1);
    assert.equal(input.rules[0].verb, "edit");
    assert(Object.isFrozen(input.base));
    const compare = previewPolicyComparison()(input);
    assert.equal(typeof compare, "function");
    arms.push({
      name,
      db,
      run() {
        const time = (fn) => {
          const start = performance.now(),
            initial = process.threadCpuUsage();
          const value = fn();
          const ms = performance.now() - start,
            cpu = process.threadCpuUsage(initial);
          return { value, ms, cpuMs: (cpu.user + cpu.system) / 1000 };
        };
        const materialize = time(() => materializePreview(input));
        const engine = time(() =>
          computeDraftPreview(materialize.value, undefined, compare),
        );
        assert.equal(engine.value.status, "ready");
        return {
          result: engine.value,
          metrics: {
            materializeMs: materialize.ms,
            materializeCpuMs: materialize.cpuMs,
            engineMs: engine.ms,
            engineCpuMs: engine.cpuMs,
          },
        };
      },
    });
  }
  for (let pair = 0; pair < 14; pair++) {
    let expected;
    for (const arm of pair % 2 ? [...arms].reverse() : arms) {
      const { result, metrics } = arm.run();
      if (expected) assert.deepStrictEqual(result, expected);
      else expected = result;
      console.log(
        JSON.stringify({
          pair,
          warmup: pair < 4,
          arm: arm.name,
          verb: "edit",
          ...metrics,
        }),
      );
    }
  }
} finally {
  for (const arm of arms) await arm.db.destroy();
}
