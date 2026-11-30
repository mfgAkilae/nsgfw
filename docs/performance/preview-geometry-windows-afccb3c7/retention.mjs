import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { openDatabase } from "@nsgfw/db";
import { engineVersion } from "@nsgfw/engine";
import { session, rule, tenantId } from "./estate.mjs";

// Exactly one new draft per invocation. V2 is an offline fixture stamp over the
// same interval-versioned values. All edits and preview reads use normal REST.
const phase = process.env.BENCH_PROBE;
const db = openDatabase(process.env.DATABASE_URL);
try {
  if (phase === "v2-change") {
    await db.transaction().execute(async trx => {
      const closed = await trx.updateTable("change_set").set({discarded:true})
        .where("discarded","=",false).where("base_version","=",1).executeTakeFirst();
      assert.equal(Number(closed.numUpdatedRows),21);
      const set = await trx.insertInto("change_set").values({
        tenant_id: tenantId, owner_id: "publisher", base_version: 1,
        revision: 1, discarded: true,
      }).returning("id").executeTakeFirstOrThrow();
      await trx.insertInto("rule_base_version").values({ number: 2 }).execute();
      await trx.insertInto("version_commit").values({ number: 2, set_id: set.id,
        revision: 1, edit_token: "retention-v2", tool_path_review: JSON.stringify({ reviewKey: "2".repeat(64) }),
        actor_name: "publisher", actor_id: "publisher", description: "Retention fixture V2",
        ticket: "", engine_version: engineVersion }).execute();
    });
  }
  const id = "probe-" + phase;
  const { cookie } = await session(db, id);
  async function request(path, body) {
    const response = await fetch("http://api:8080" + path, {
      method: body ? "PUT" : "GET",
      headers: { cookie, origin: "https://bench.invalid", "content-type": "application/json" },
      body: body && JSON.stringify(body), signal: AbortSignal.timeout(90000),
    });
    assert.equal(response.ok, true, path + " " + response.status);
    return response.json();
  }
  const { token } = await request("/api/rule-base");
  const { changeSet } = await request("/api/rules/" + id, {
    token, verb: "create", rule: rule(id, ["z0"], ["a9999"]),
  });
  const deadline = Date.now()+90000;
  for (;;) {
    assert(Date.now() < deadline, "Preview timed out");
    const v = await request("/api/change-sets/current/preview");
    assert.equal(v.setId, changeSet.id);
    assert.equal(v.revision, 1);
    if (v.summary) {
      assert.equal(v.summary.status, "ready");
      assert.equal(v.summary.nsgs, 1);
      break;
    }
    await sleep(75);
  }
  const { artifact } = await request("/api/change-sets/" + changeSet.id + "/previews/1");
  assert.equal(artifact.edits.at(-1).name, id);
  assert.deepEqual(artifact.preview.nsgs.map(row => row.managedNsgId), ["n0"]);
  console.log(JSON.stringify({phase, id, set:changeSet.id, revision:1}));
} finally {
  await db.destroy();
}
