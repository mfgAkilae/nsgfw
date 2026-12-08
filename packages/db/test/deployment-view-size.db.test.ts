import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, it } from "vitest";
import {
  deploymentDetail,
  deploymentDetailQuery,
  migrate,
  openDatabase,
} from "../src/index.js";
import { barrierViewer, seedBarrierView } from "./barrier-view-seed.js";

// Issue 247: the Deployment view of a member-step barrier with 2,000 writes on
// each side. Fresh tables have no statistics, as on a CI runner, and there
// the planner scanned one set of writes for each write of the other. Once
// analyzed, the planner multiplied a subquery per write by the writes, and
// the plan crossed the JIT thresholds, which cost about 10 s per read.
it.each([false, true])(
  "reads the Deployment view of 2,000 writes on each side of a barrier (held %s) within the runtime's timeout and below the JIT threshold",
  async (held) => {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL is required for DB tests.");
    const root = openDatabase(url, "migrate");
    const schema = "view_size_" + randomUUID().replaceAll("-", "");
    const scoped = new URL(url);
    scoped.searchParams.set(
      "options",
      [
        scoped.searchParams.get("options"),
        "-c search_path=" + schema,
        // A runaway plan fails here instead of filling the disk.
        "-c temp_file_limit=256MB",
      ]
        .filter(Boolean)
        .join(" "),
    );
    const db = openDatabase(scoped.href, "migrate"),
      runtime = openDatabase(scoped.href);
    try {
      await root.schema.createSchema(schema).execute();
      await migrate(db);
      const sides = 2000;
      const { tenant, own, peer, version, barrier } = await seedBarrierView(
        db,
        {
          held,
          sides,
          analyzed: false,
        },
      );
      const ownKey = { environmentId: own, version },
        peerKey = { environmentId: peer, version };
      const views = [
        { key: ownKey, writes: sides },
        { key: peerKey, writes: sides + 1 },
      ];
      const {
        rows: [jit],
      } = await sql<{
        cost: number;
      }>`select current_setting('jit_above_cost')::float8 as cost`.execute(db);
      const checkCost = async () => {
        for (const { key } of views) {
          const {
            rows: [plan],
          } = await sql<{
            "QUERY PLAN": [{ Plan: { "Total Cost": number } }];
          }>`explain (format json) ${deploymentDetailQuery(tenant, barrierViewer, key)}`.execute(
            db,
          );
          expect(plan?.["QUERY PLAN"][0].Plan["Total Cost"]).toBeLessThan(
            jit?.cost ?? 0,
          );
        }
      };
      const read = async () => {
        const ownDetail = await deploymentDetail(
          runtime,
          tenant,
          barrierViewer,
          ownKey,
        );
        expect(ownDetail?.writes).toHaveLength(sides);
        const firstWaiting = ownDetail?.writes[0]?.waitingWrites ?? [];
        expect(firstWaiting).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              environmentId: peer,
              version,
              resourceId: barrier,
              kind: "memberBarrier",
              ...(held ? { reason: "drift" } : {}),
            }),
          ]),
        );
        const peerDetail = await deploymentDetail(
          runtime,
          tenant,
          barrierViewer,
          peerKey,
        );
        expect(peerDetail?.writes).toHaveLength(sides + 1);
        expect(peerDetail?.writes[1]?.waits.length).toBeGreaterThan(0);
      };
      await checkCost();
      await read();
      await sql`analyze`.execute(db);
      await checkCost();
      await read();
    } finally {
      await runtime.destroy();
      await db.destroy();
      await root.schema.dropSchema(schema).cascade().execute();
      await root.destroy();
    }
  },
  120000,
);

it("shows cross-Environment settle waitingWrites without peerEnvironment and accepts uppercase UUID keys", async () => {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required for DB tests.");
  const root = openDatabase(url, "migrate");
  const schema = "view_edge_" + randomUUID().replaceAll("-", "");
  const scoped = new URL(url);
  scoped.searchParams.set(
    "options",
    [scoped.searchParams.get("options"), "-c search_path=" + schema]
      .filter(Boolean)
      .join(" "),
  );
  const db = openDatabase(scoped.href, "migrate"),
    runtime = openDatabase(scoped.href);
  try {
    await root.schema.createSchema(schema).execute();
    await migrate(db);
    const { tenant, own, peer, version } = await seedBarrierView(db, {
      held: false,
      sides: 1,
      analyzed: true,
    });
    const ownWrite = await sql<{ id: string; resource_id: string }>`
      update arm_resource_write set status='confirmed',confirmed_at=now(),succeeded_at=now()
      where environment_id=${own} and version=${version}
      returning id,resource_id`.execute(db);
    const prior = ownWrite.rows[0];
    if (!prior) throw new Error("Expected seeded write.");
    const settleId = "nsg:inherited-settle";
    const settleResource =
      "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/bench/providers/Microsoft.Network/networkSecurityGroups/nsg-peer";
    await sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,dependencies,scopes)
      values(${peer}::uuid,${version},${settleId},99,${settleResource},'updateNsg',
        ${JSON.stringify([{ id: prior.id, version, wait: "settle", crossings: [], seconds: 3600 }])}::jsonb,'[]')`.execute(
      db,
    );
    await sql`insert into audit_entry(id,"timestamp","tenantId","actorId",actor,kind,action,subject,reason,"setId",result,scopes,hash)
      select 1,now(),${tenant},'nsgfw','nsgfw','automatic','armResourceWrite',
        ${`V${String(version)} · updateNic ${prior.resource_id}`},'Test',c.set_id,'sending',
        array[${`environment:${own}`}],repeat('a',64)
      from version_commit c where c.number=${version}`.execute(db);
    const detail = await deploymentDetail(runtime, tenant, barrierViewer, {
      environmentId: own.toUpperCase(),
      version,
    });
    expect(detail?.writes).toHaveLength(1);
    expect(detail?.writes[0]?.attempts).toBe(1);
    expect(detail?.writes[0]?.waitingWrites).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          environmentId: peer,
          version,
          resourceId: settleResource,
        }),
      ]),
    );
  } finally {
    await runtime.destroy();
    await db.destroy();
    await root.schema.dropSchema(schema).cascade().execute();
    await root.destroy();
  }
}, 60000);
