import { randomUUID } from "node:crypto";
import { sql, type Kysely, type RawBuilder } from "kysely";
import { expect, it } from "vitest";
import {
  dueArmDeployments,
  endedDeploymentsQuery,
  localWorkQuery,
  migrate,
  openDatabase,
} from "../src/index.js";
import type { Database } from "../src/index.js";
import { onlyPeerWork } from "../src/arm-write-waits.js";
import { nic, seed } from "./peer-lease-fixture.js";

interface PlanNode {
  "Actual Rows": number;
  "Actual Loops": number;
  "Total Cost"?: number;
  Plans?: PlanNode[];
}

// The rows all plan nodes return, over all their loops: a nested loop over
// two sets of writes returns the inner one once for each outer write.
async function rowsReturned(db: Kysely<Database>, query: RawBuilder<unknown>) {
  const {
    rows: [plan],
  } = await sql<{
    "QUERY PLAN": [{ Plan: PlanNode }];
  }>`explain (analyze, timing off, format json) ${query}`.execute(db);
  const sum = (node: PlanNode): number =>
    node["Actual Rows"] * node["Actual Loops"] +
    (node.Plans ?? []).reduce((total, child) => total + sum(child), 0);
  return plan ? sum(plan["QUERY PLAN"][0].Plan) : 0;
}

async function planCost(db: Kysely<Database>, query: RawBuilder<unknown>) {
  const {
    rows: [plan],
  } = await sql<{
    "QUERY PLAN": [{ Plan: PlanNode }];
  }>`explain (format json) ${query}`.execute(db);
  return plan?.["QUERY PLAN"][0].Plan["Total Cost"] ?? 0;
}

// Issue 250: the planner estimates the writes of a Deployment from the
// average of the table. For one Deployment much larger than the others, or
// without statistics, it chose nested loops, and both checks grew with the
// square of the writes: 2.4 to 4.7 s at 5,000 writes, above the runtime's
// statement timeout. Testing both held=false (pending barrier, 1 root write)
// and held=true (confirmed drift-held barrier, all 5,000 writes in root)
// ensures both the jsonb maps and writeWaitQuery's askedWrites key lookup
// stay linear without statistics.
it.each([false, true])(
  "decides the peer lease and the failure of a Deployment much larger than the others (held %s) in time linear in its writes, with and without statistics",
  async (held) => {
    if (!process.env.DATABASE_URL)
      throw new Error("DATABASE_URL required for the peer lease test.");
    const writes = 5000;
    const url = new URL(process.env.DATABASE_URL);
    const root = openDatabase(url.href, "migrate");
    const schema = "lease_skew_" + randomUUID().replaceAll("-", "");
    url.searchParams.set("options", "-c search_path=" + schema);
    const db = openDatabase(url.href, "migrate"),
      runtime = openDatabase(url.href);
    try {
      await root.schema.createSchema(schema).execute();
      await migrate(db);
      // One waiting Deployment with 5,000 writes behind a barrier that waits
      // for another Environment, and 200 other Environments with 19 small
      // Deployments each. Autovacuum stays off until the test analyzes.
      const { tenant, peer, version } = await seed(db, {
        name: "skew",
        held,
        befores: 1,
        afters: writes,
        history: 0,
        skew: true,
        statistics: false,
      });
      const failed = "nic1:" + nic("failed", 0).toLowerCase();
      const lease = sql`select ${onlyPeerWork(tenant)} as only from arm_deployment d
        where d.environment_id=${peer} and d.version=${version}`;
      const localWork = localWorkQuery(tenant, peer, version);
      const {
        rows: [jit],
      } = await sql<{
        cost: number;
      }>`select current_setting('jit_above_cost')::float8 as cost`.execute(db);
      const maxRows = (held ? 50 : 10) * writes;
      const checkLease = async () => {
        expect(
          (await sql<{ only: boolean }>`${lease}`.execute(runtime)).rows,
        ).toEqual([{ only: true }]);
        expect((await localWork.execute(runtime)).rows).toEqual([
          { due: false },
        ]);
        expect(
          (await dueArmDeployments(runtime, tenant)).map((e) => e.id),
        ).not.toContain(peer);
        expect(await rowsReturned(db, lease)).toBeLessThan(maxRows);
        expect(await planCost(db, localWork)).toBeLessThan(jit?.cost ?? 0);
      };
      // The worker's sweep once a write of the Deployment failed.
      const checkFailure = async () => {
        await sql`update arm_deployment set status='running' where environment_id=${peer} and version=${version}`.execute(
          db,
        );
        await sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,dependencies,scopes,status,error)
          values(${peer},${version},${failed},${writes + 1},${nic("failed", 0)},'updateNic','[]','[]','failed','ARM write failed.')`.execute(
          db,
        );
        const ended = endedDeploymentsQuery(tenant, peer);
        expect(
          (await ended.execute(runtime)).rows.map((e) => [
            e.version,
            e.failure,
          ]),
        ).toEqual([[version, "ARM write failed."]]);
        expect(await rowsReturned(db, ended)).toBeLessThan(maxRows);
        await sql`delete from arm_resource_write where (version,id)=(${version},${failed})`.execute(
          db,
        );
        await sql`update arm_deployment set status='waiting' where environment_id=${peer} and version=${version}`.execute(
          db,
        );
      };
      await checkLease();
      await checkFailure();
      await sql`analyze`.execute(db);
      await checkLease();
      await checkFailure();
    } finally {
      await runtime.destroy();
      await db.destroy();
      await root.schema.dropSchema(schema).ifExists().cascade().execute();
      await root.destroy();
    }
  },
  120000,
);
