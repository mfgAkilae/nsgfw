import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { loadPreviewSource, materializePreview, openDatabase } from "@nsgfw/db";
import { computeDraftPreview } from "@nsgfw/engine";

// PostgreSQL jsonb can reorder object keys. Preserve arrays and sort only keys.
function bytes(value) {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]]))
      : v);
}
const digest = v => createHash("sha256").update(bytes(v)).digest("hex");
const db = openDatabase(process.env.DATABASE_URL, "migrate");
async function compare(trx, version, expected) {
  const rows = await trx.selectFrom("change_set_preview as p")
    .innerJoin("change_set as s", "s.id", "p.set_id")
    .select(["p.set_id", "p.revision", "p.result"]).where("s.base_version","=",version)
    .orderBy("p.set_id").execute();
  assert.equal(rows.length, expected);
  if (version === 1) {
    // Preserve the V1 snapshot while the retention fixture closes the V1
    // drafts for V2. All reference computation waits until API shutdown.
    writeFileSync("/tmp/v1-snapshot", String(rows.length));
    const deadline = Date.now() + 300000;
    while (!existsSync("/tmp/release-reference")) {
      assert(Date.now() < deadline, "Reference release timed out");
      await sleep(250);
    }
  }
  for (const { set_id, revision, result } of rows) {
    const source = await loadPreviewSource(trx, { set_id, revision });
    assert(source);
    const reference = JSON.parse(JSON.stringify(computeDraftPreview(materializePreview(source))));
    const persistedSha256 = digest(result), referenceSha256 = digest(reference);
    console.log(JSON.stringify({ phase: "reference", set: set_id, revision,
      id: result.edits?.at(-1)?.name, persistedSha256, referenceSha256 }));
    assert.deepEqual(result, reference);
    assert.equal(result.status, "ready");
  }
}
try {
  for (const [version, expected] of [[1, 21],[2, 3]]) {
    await db.transaction().setIsolationLevel("repeatable read")
      .execute(trx => compare(trx, version, expected));
  }
} finally {
  await db.destroy();
}
