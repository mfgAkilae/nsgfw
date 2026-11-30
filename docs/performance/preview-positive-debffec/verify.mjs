import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { loadPreview, materializePreview, openDatabase } from "@nsgfw/db";
import {
  computeDraftPreview,
  previewSummary,
  engineVersion,
} from "@nsgfw/engine";
const rows = readFileSync(process.argv[2], "utf8")
  .split("\n")
  .filter((x) => x.startsWith("{"))
  .map((x) => JSON.parse(x));
const deploymentPaths = process.argv[3]
  ? JSON.parse(readFileSync(process.argv[3], "utf8"))
  : [];
const jobs = rows.filter((x) => x.wallReady);
const waves = rows.filter((row) => row.phase === "starting samples");
assert.equal(waves.length, 1);
assert(waves[0].editors > 0);
assert.equal(jobs.length, waves[0].editors);
const db = openDatabase(process.env.DATABASE_URL);
try {
  for (const job of jobs) {
    assert(!job.error);
    const revision = 1;
    const source = await loadPreview(
      db,
      { set_id: job.setId, revision },
      deploymentPaths,
    );
    const draft = materializePreview(source);
    const result = computeDraftPreview(draft);
    assert.equal(result.status, "ready");
    assert.deepStrictEqual(
      result.toolPaths.results.map((r) => r.path),
      source.toolPaths.paths,
    );
    const sqlRow = await db
      .selectFrom("change_set_preview")
      .select(["result", "summary"])
      .where("set_id", "=", job.setId)
      .where("revision", "=", revision)
      .executeTakeFirstOrThrow();
    assert.deepStrictEqual(sqlRow.result, JSON.parse(JSON.stringify(result)));
    assert.deepStrictEqual(
      sqlRow.summary,
      JSON.parse(
        JSON.stringify({
          ...previewSummary(result),
          readBaseVersion: source.baseVersion,
          reviewEngine: engineVersion,
        }),
      ),
    );
    console.log(
      JSON.stringify({
        id: job.setId,
        revision,
        digest: createHash("sha256")
          .update(JSON.stringify(sqlRow.result))
          .digest("hex"),
        rules: result.edits.length,
        reviewPaths: source.toolPaths.paths.length,
      }),
    );
  }
} finally {
  await db.destroy();
}
