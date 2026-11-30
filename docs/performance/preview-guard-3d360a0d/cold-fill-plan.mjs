import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { openDatabase } from "@nsgfw/db";
import { previewDeployedResourcesReader } from "../node_modules/@nsgfw/db/dist/preview-deployed-state.js";
import { tenantId } from "./estate.mjs";

assert.equal(process.env.BENCH_ISOLATED, "1");
assert.equal(process.env.DATABASE_URL, "postgresql://postgres@db/previewload");
const db = openDatabase(process.env.DATABASE_URL, "migrate");
let captured;
const capture = db.withPlugin({
  transformQuery({ node, queryId }) {
    const query = db.getExecutor().compileQuery(node, queryId);
    if (
      /^with observed as (?:not )?materialized\s*\(/i.test(query.sql.trim())
    ) {
      assert.equal(captured, undefined);
      captured = query;
    }
    return node;
  },
  async transformResult({ result }) {
    return result;
  },
});
function planSummary(data) {
  const plan = data.Plan;
  const nodes = [];
  function visit(node) {
    if (node["Node Type"] === "Sort" || node["Node Type"] === "CTE Scan") {
      nodes.push([
        node["Node Type"],
        node["Sort Method"] ?? node["CTE Name"],
        node["Sort Space Type"],
        node["Sort Space Used"],
      ]);
    }
    for (const child of node.Plans ?? []) visit(child);
  }
  visit(plan);
  return {
    ms: data["Execution Time"],
    rows: plan["Actual Rows"],
    tempRead: plan["Temp Read Blocks"],
    tempWritten: plan["Temp Written Blocks"],
    sharedHits: plan["Shared Hit Blocks"],
    sharedReads: plan["Shared Read Blocks"],
    nodes,
  };
}
try {
  await capture
    .transaction()
    .setIsolationLevel("repeatable read")
    .execute(async (trx) => {
      const read = previewDeployedResourcesReader();
      assert.equal((await read(trx, tenantId)).length, 40000);
      assert.ok(captured);
      const queries = {};
      for (const form of ["materialized", "not materialized"]) {
        queries[form] = captured.sql.replace(
          /with observed as (?:not )?materialized/i,
          "with observed as " + form,
        );
      }
      assert.notEqual(queries.materialized, queries["not materialized"]);
      const run = (sql) => trx.executeQuery({ ...captured, sql });
      const settings = await trx.executeQuery({
        ...captured,
        sql: "select current_setting('work_mem') as work_mem, version() as server",
        parameters: [],
      });
      const evidence = { settings: settings.rows[0], digests: {}, plans: [] };
      for (const [form, sql] of Object.entries(queries)) {
        const { rows } = await run(sql);
        assert.equal(rows.length, 40000);
        const hash = createHash("sha256");
        for (const row of rows) hash.update(JSON.stringify(row)).update("\n");
        evidence.digests[form] = hash.digest("hex");
        await run("explain (analyze,buffers,format json) " + sql);
      }
      assert.equal(
        evidence.digests.materialized,
        evidence.digests["not materialized"],
      );
      for (const forms of [
        ["materialized", "not materialized"],
        ["not materialized", "materialized"],
        ["materialized", "not materialized"],
        ["not materialized", "materialized"],
      ]) {
        for (const form of forms) {
          const { rows } = await run(
            "explain (analyze,buffers,format json) " + queries[form],
          );
          evidence.plans.push({
            form,
            ...planSummary(rows[0]["QUERY PLAN"][0]),
          });
        }
      }
      console.log(JSON.stringify(evidence));
    });
} finally {
  await db.destroy();
}
