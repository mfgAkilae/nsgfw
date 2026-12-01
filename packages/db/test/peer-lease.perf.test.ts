import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { sql, type Kysely } from "kysely";
import { expect, it } from "vitest";
import { dueArmDeployments, migrate, openDatabase } from "../src/index.js";
import type { Database } from "../src/index.js";
import { onlyPeerWork } from "../src/arm-write-waits.js";

// Issue 235. Run with
// `NSGFW_BENCH=1 DATABASE_URL=… pnpm exec vitest run --project perf peer-lease.perf`;
// the rows go to NSGFW_BENCH_OUT as JSON. Each scenario seeds a fresh schema:
// the Deployment of the writes after one member-step barrier in Environment
// peer, the writes before it in Environment own, and optionally older
// Versions of those writes in own.
const runs = Number(process.env.NSGFW_BENCH_RUNS ?? 3);
const afters = Number(process.env.NSGFW_BENCH_AFTERS ?? 2000);
const befores = Number(process.env.NSGFW_BENCH_BEFORES ?? 2000);
const history = Number(process.env.NSGFW_BENCH_HISTORY ?? 20000);

interface Scenario {
  name: string;
  /** Confirmed, and held again by Drift on the first write before it. */
  held: boolean;
  befores: number;
  afters: number;
  /** Older writes of the same interfaces in own. */
  history: number;
}
const scenarios: Scenario[] = [
  { name: "held", held: true, befores: 1, afters, history: 0 },
  { name: "waiting", held: false, befores: 1, afters, history: 0 },
  { name: "waiting-befores", held: false, befores, afters, history: 0 },
  { name: "waiting-history", held: false, befores, afters, history },
];

const nic = (prefix: string, i: number) =>
  `/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/bench/providers/Microsoft.Network/networkInterfaces/${prefix}-${String(i).padStart(5, "0")}`;

async function seed(db: Kysely<Database>, s: Scenario) {
  const tenant = randomUUID(),
    own = randomUUID(),
    peer = randomUUID(),
    actor = randomUUID();
  const older = Math.ceil(s.history / s.befores);
  const version = older + 1;
  const barrier = "barrier:" + "5".repeat(32);
  await sql`update instance_recovery set checked_at=clock_timestamp(),check_pending=false`.execute(
    db,
  );
  await sql`insert into environment(id,tenant_id,name,scope,deployment_mode,nsg_pattern,resource_group_pattern,inventory,checked_at,next_check_at)
    values(${own},${tenant},'Own','{}','ARM','test','test','verified',now(),now()),
      (${peer},${tenant},'Peer','{}','ARM','test','test','verified',now(),now())`.execute(
    db,
  );
  await sql`insert into user_preferences(tenant_id,object_id) values(${tenant},${actor})`.execute(
    db,
  );
  await db.transaction().execute(async (trx) => {
    await sql`insert into change_set(id,tenant_id,owner_id,base_version,revision)
      select ('00000000-0000-0000-0000-'||lpad(n::text,12,'0'))::uuid,${tenant}::uuid,${actor}::uuid,0,1 from generate_series(1,${version}) n`.execute(
      trx,
    );
    await sql`insert into rule_base_version select generate_series(1,${version})`.execute(
      trx,
    );
    await sql`insert into version_commit(number,set_id,revision,edit_token,actor_name,description,ticket,engine_version,tool_path_review)
      select n,('00000000-0000-0000-0000-'||lpad(n::text,12,'0'))::uuid,1,'bench','Bench','Peer lease','BENCH-235','test',jsonb_build_object('reviewKey',repeat('0',64))
      from generate_series(1,${version}) n`.execute(trx);
    await sql`set constraints dispatch_arm immediate`.execute(trx);
    await sql`insert into arm_deployment(environment_id,version,status,prechecked,plan_version,settle_from)
      select ${own}::uuid,n,case when n=${version} then 'running' else 'deployed' end,true,n,now() from generate_series(1,${version}) n
      union all select ${peer}::uuid,${version},'waiting',true,${version},now()`.execute(
      trx,
    );
  });
  // The writes before the barrier: older Versions confirmed, the current one
  // confirmed when the barrier is, else pending.
  await sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,dependencies,scopes,status,confirmed_at,succeeded_at)
    select ${own}::uuid,v,'nic1:'||lower(r.id),i,r.id,'updateNic','[]','[]',
      case when v<${version} or ${s.held} then 'confirmed' else 'pending' end,
      case when v<${version} or ${s.held} then now()-interval '10 minutes' end,
      case when v<${version} or ${s.held} then now()-interval '10 minutes' end
    from generate_series(1,${version}) v cross join generate_series(0,${s.befores - 1}) i
    cross join lateral (select ${nic("own", 0).slice(0, -5)}::text||lpad(i::text,5,'0') id) r`.execute(
    db,
  );
  await sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,dependencies,scopes,status,confirmed_at,succeeded_at)
    select ${peer}::uuid,${version},${barrier},0,${barrier},'memberBarrier',
      jsonb_agg(jsonb_build_object('id','nic1:'||lower(r.id),'wait','succeeded','crossings','[]'::jsonb,'seconds',0,
        'peerEnvironment',${own}::text,'peerResource',lower(r.id),'peerTarget',jsonb_build_object('nicId',r.id,'asgs','[]'::jsonb)) order by i),
      '[]',case when ${s.held} then 'confirmed' else 'pending' end,
      case when ${s.held} then now()-interval '10 minutes' end,case when ${s.held} then now()-interval '10 minutes' end
    from generate_series(0,${s.befores - 1}) i
    cross join lateral (select ${nic("own", 0).slice(0, -5)}::text||lpad(i::text,5,'0') id) r`.execute(
    db,
  );
  await sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,dependencies,scopes)
    select ${peer}::uuid,${version},'nic2:'||lower(r.id),i+1,r.id,'updateNic',
      jsonb_build_array(jsonb_build_object('id',${barrier}::text,'wait','settle','crossings','[]'::jsonb,'seconds',60)),'[]'
    from generate_series(0,${s.afters - 1}) i
    cross join lateral (select ${nic("peer", 0).slice(0, -5)}::text||lpad(i::text,5,'0') id) r`.execute(
    db,
  );
  if (s.held) {
    await sql`insert into deployed_member(environment_id,kind,resource_id,value,arm_state,confirmed_at)
      select ${own}::uuid,'nic',r.id,jsonb_build_object('nicId',r.id,'asgs','[]'::jsonb),'{}',now()-interval '10 minutes'
      from generate_series(0,${s.befores - 1}) i
      cross join lateral (select ${nic("own", 0).slice(0, -5)}::text||lpad(i::text,5,'0') id) r`.execute(
      db,
    );
    await sql`insert into resource_drift(environment_id,kind,resource_id,baseline,differences,detected_at,checked_at,source)
      values(${own},'nic',${nic("own", 0).toLowerCase()},'{}','[]',now(),now(),'poll')`.execute(
      db,
    );
  }
  await sql`analyze`.execute(db);
  return { tenant, own, peer, version };
}

function median(times: number[]) {
  const sorted = [...times].sort((a, b) => a - b);
  return Math.round(sorted[Math.floor((sorted.length - 1) / 2)] ?? 0);
}

it("decides the peer lease in time linear in the writes of the Environment", async () => {
  if (!process.env.DATABASE_URL)
    throw new Error("DATABASE_URL required for the peer lease benchmark.");
  const rows: Record<string, unknown>[] = [];
  for (const scenario of scenarios) {
    const url = new URL(process.env.DATABASE_URL);
    const root = openDatabase(url.href, "migrate");
    const schema = "lease_" + randomUUID().replaceAll("-", "");
    url.searchParams.set("options", "-c search_path=" + schema);
    // Without the runtime's statement timeout, so a slow check is measured
    // rather than cancelled; the runtime pool below shows whether it fits.
    const db = openDatabase(url.href, "migrate"),
      runtime = openDatabase(url.href);
    try {
      await root.schema.createSchema(schema).execute();
      await migrate(db);
      const { tenant, peer, version } = await seed(db, scenario);
      const withinTimeout = await dueArmDeployments(runtime, tenant).then(
        () => true,
        () => false,
      );
      const query = sql<{
        only: boolean;
      }>`select ${onlyPeerWork(tenant)} as only from arm_deployment d where d.environment_id=${peer} and d.version=${version}`;
      const only = (await query.execute(db)).rows[0]?.only;
      expect(only).toBe(true);
      if (process.env.NSGFW_BENCH_PLANS) {
        const { rows: lines } = await sql<{
          "QUERY PLAN": string;
        }>`explain (analyze, buffers) ${query}`.execute(db);
        writeFileSync(
          `${process.env.NSGFW_BENCH_PLANS}/${scenario.name}.txt`,
          lines.map((l) => l["QUERY PLAN"]).join("\n"),
        );
      }
      const planning: number[] = [],
        execution: number[] = [],
        jit: number[] = [],
        due: number[] = [];
      for (let i = 0; i < runs; i++) {
        const {
          rows: [plan],
        } = await sql<{
          "QUERY PLAN": [
            {
              "Planning Time": number;
              "Execution Time": number;
              JIT?: { Timing: { Total: number } };
            },
          ];
        }>`explain (analyze, format json) ${query}`.execute(db);
        const result = plan?.["QUERY PLAN"][0];
        planning.push(result?.["Planning Time"] ?? 0);
        execution.push(result?.["Execution Time"] ?? 0);
        jit.push(result?.JIT?.Timing.Total ?? 0);
        const start = performance.now();
        const ids = (await dueArmDeployments(db, tenant)).map((e) => e.id);
        due.push(performance.now() - start);
        expect(ids).not.toContain(peer);
      }
      const row = {
        scenario: scenario.name,
        befores: scenario.befores,
        afters: scenario.afters,
        history: scenario.history,
        planningMs: median(planning),
        executionMs: median(execution),
        jitMs: median(jit),
        dueMs: median(due),
        withinTimeout,
      };
      console.log(JSON.stringify(row));
      rows.push(row);
    } finally {
      await runtime.destroy();
      await db.destroy();
      await root.schema.dropSchema(schema).cascade().execute();
      await root.destroy();
    }
  }
  if (process.env.NSGFW_BENCH_OUT)
    writeFileSync(process.env.NSGFW_BENCH_OUT, JSON.stringify(rows, null, 2));
});
