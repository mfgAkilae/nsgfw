import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import { performance } from "node:perf_hooks";
import { auditHash, collectAudit, openDatabase } from "@nsgfw/db";
import { rule, session, tenantId } from "./estate.mjs";

const comparisons = [];
let compared = 0;
let projectedCases = 0;
globalThis.measureWorkspace = (render, body) => {
  function measure(encode) {
    const wall = performance.now(),
      cpu = process.threadCpuUsage();
    const bytes = encode();
    const used = process.threadCpuUsage(cpu);
    return { bytes, us: used.user + used.system, ms: performance.now() - wall };
  }
  const native = () => Buffer.from(JSON.stringify(body));
  const selected = () => render(body);
  let candidate;
  for (let pair = 0; pair < 2; pair++) {
    let reference;
    if ((compared + pair) % 2) {
      candidate = measure(selected);
      reference = measure(native);
    } else {
      reference = measure(native);
      candidate = measure(selected);
    }
    assert(candidate.bytes?.equals(reference.bytes));
    comparisons.push({
      ascii: !body.rules.some((r) => r.comment.includes("🌍")),
      revision: body.changeSet.revision,
      bytes: reference.bytes.length,
      sha256: createHash("sha256").update(candidate.bytes).digest("hex"),
      nativeUs: reference.us,
      candidateUs: candidate.us,
      nativeMs: reference.ms,
      candidateMs: candidate.ms,
    });
  }
  if (compared === 0) {
    const mutable = { ...body.zones[0], prefixes: ["10.0.0.0/8"] };
    Object.freeze(mutable);
    const inputs = [
      {
        ...body,
        zones: [body.zones[0], body.zones[1]],
        objects: [body.objects[1]],
        scoped: true,
      },
      {
        ...body,
        zones: [body.zones[0], body.zones[2]],
        objects: [],
        scoped: true,
      },
      {
        ...body,
        zones: [body.zones[2], body.zones[0]],
        objects: [...body.objects].reverse(),
      },
      { ...body, zones: [body.zones[0], mutable] },
      { ...body, zones: [], objects: [] },
    ];
    for (const input of inputs) {
      const native = Buffer.from(JSON.stringify(input)),
        output = render(input) ?? Buffer.from(JSON.stringify(input));
      assert(output.equals(native));
      projectedCases++;
    }
    mutable.prefixes.push("172.16.0.0/12");
    const output = render(inputs[3]) ?? Buffer.from(JSON.stringify(inputs[3]));
    assert(output.equals(Buffer.from(JSON.stringify(inputs[3]))));
    projectedCases++;
  }
  compared++;
  return candidate.bytes;
};
registerHooks({
  load(url, context, next) {
    const module = next(url, context);
    if (!url.endsWith("/dist/rule-routes.js")) return module;
    const label = "const bytes = encodeWorkspace(result.body);";
    const source = module.source.toString();
    assert.equal(source.split(label).length, 2);
    return {
      ...module,
      source: source.replace(
        label,
        "const bytes = globalThis.measureWorkspace(encodeWorkspace, result.body);",
      ),
    };
  },
});
const { buildAppServer } = await import("../dist/http.js");
const db = openDatabase(process.env.DATABASE_URL);
const origin = "https://bench.invalid";
const app = await buildAppServer(undefined, {
  db,
  origin,
  tenantId,
  identityProvider: {},
  accessContact: "",
});
try {
  for (let i = 0; i < 4; i++) {
    const { cookie, principal } = await session(db, "differential-" + i);
    const headers = { cookie, origin };
    const get = () =>
      app.inject({ method: "GET", url: "/api/rule-base", headers });
    let workspace = (await get()).json();
    assert.equal(workspace.rules.length, 10000);
    assert.equal(workspace.zones.length, 20000);
    assert.equal(workspace.objects.length, 10000);
    const id = "probe-" + i;
    for (const rev of [1, 2]) {
      const verb = rev === 1 ? "create" : "edit";
      const change = {
        ...rule(id, ["z0"], ["a9999"]),
        comment: i % 2 === 0 ? "ASCII " + rev : 'Ü 🌍 "escape"\n @' + rev,
      };
      const issued = workspace.token;
      const payload = { token: issued, verb, rule: change };
      const put = await app.inject({
        method: "PUT",
        url: "/api/rules/" + id,
        headers,
        payload,
      });
      assert.equal(put.statusCode, 200);
      assert.equal(
        put.headers["content-type"],
        "application/json; charset=utf-8",
      );
      assert.equal(
        Number(put.headers["content-length"]),
        put.rawPayload.length,
      );
      workspace = put.json();
      const follow = await get();
      assert.equal(follow.statusCode, 200);
      assert.deepEqual(follow.json(), workspace);
      assert.equal(workspace.authorId, principal);
      assert.equal(workspace.changeSet.revision, rev);
      const stale = await app.inject({
        method: "PUT",
        url: "/api/rules/" + id,
        headers,
        payload,
      });
      assert.equal(stale.statusCode, 409);
    }
  }
  assert.equal(compared, 8);
  const { entries } = await collectAudit(db, { limit: 300 });
  let previousHash = null;
  for (const e of entries) {
    assert.equal(e.previousHash, previousHash);
    assert.equal(
      auditHash({ ...e, timestamp: e.timestamp.toISOString() }),
      e.hash,
    );
    previousHash = e.hash;
  }
  assert.equal(
    entries.filter((e) => e.action === "createRule" || e.action === "editRule")
      .length,
    8,
  );
  console.log(
    JSON.stringify({
      phase: "workspace differential",
      compared,
      readAfterWrite: 8,
      stale: 8,
      chainEntries: entries.length,
      projectedCases,
      comparisons,
    }),
  );
} finally {
  await app.close();
  await db.destroy();
}
