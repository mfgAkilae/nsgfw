import assert from "node:assert/strict";
import { openDatabase } from "@nsgfw/db";
import { observedPreviewState } from "../node_modules/@nsgfw/db/dist/draft-previews.js";
import { previewDeployedResourcesReader } from "../node_modules/@nsgfw/db/dist/preview-deployed-state.js";
import { withinJsonBudget } from "../node_modules/@nsgfw/db/dist/retained-json.js";
import { tenantId } from "./estate.mjs";
import { statementTimes } from "./statements.mjs";

assert.equal(process.env.BENCH_ISOLATED, "1");
assert.equal(process.env.DATABASE_URL, "postgresql://postgres@db/previewload");
const db = openDatabase(process.env.DATABASE_URL, "migrate");
const reader = previewDeployedResourcesReader();
const load = () =>
  db
    .transaction()
    .setIsolationLevel("repeatable read")
    .execute((trx) => observedPreviewState(trx, tenantId, reader));

function calls(before, after, prefixes) {
  return [...after.values()]
    .filter((row) => {
      const query = row.query.trim().replace(/\s+/g, " ");
      return prefixes.some((prefix) => query.startsWith(prefix));
    })
    .reduce(
      (total, row) =>
        total + Number(row.calls) - Number(before.get(row.queryid)?.calls ?? 0),
      0,
    );
}

const fullRead = [
  "select d.environment_id,d.resource_id,d.arm_state",
  "select * from (select d.environment_id,d.resource_id,d.arm_state",
  "with observed as materialized ( select d.environment_id,d.resource_id,d.arm_state",
  "with observed as not materialized ( select d.environment_id,d.resource_id,d.arm_state",
];
const tupleRead = ["with tuples as ( select"];
try {
  const initial = await statementTimes(db);
  const cold = await load();
  const coldStats = await statementTimes(db);
  const warm = await load();
  const warmStats = await statementTimes(db);
  const budget = { remaining: Number.MAX_SAFE_INTEGER };
  assert(withinJsonBudget(cold.resources, budget));
  const result = {
    phase: "snapshot warm follow-up",
    resources: cold.resources.length,
    retainedRowUnits: Number.MAX_SAFE_INTEGER - budget.remaining,
    sameRetainedResources: cold.resources === warm.resources,
    coldFullReads: calls(initial, coldStats, fullRead),
    warmFullReads: calls(coldStats, warmStats, fullRead),
    coldTupleReads: calls(initial, coldStats, tupleRead),
    warmTupleReads: calls(coldStats, warmStats, tupleRead),
  };
  console.log(JSON.stringify(result));
  assert.equal(result.resources, 40000);
  assert.equal(result.sameRetainedResources, true);
  assert.equal(result.coldFullReads, 1);
  assert.equal(result.warmFullReads, 0);
  assert.equal(result.coldTupleReads, 0);
  assert.equal(result.warmTupleReads, 1);
} finally {
  await db.destroy();
}
