import { randomUUID } from "node:crypto";
import { sql, type Kysely } from "kysely";
import type { Database } from "../src/index.js";

/** An instance viewer, who reads every write of the tenant. */
export const barrierViewer = [{ scope: "instance", role: "viewer" as const }];

export interface BarrierView {
  /** Confirmed, and held again by Drift on the first write before it. */
  held: boolean;
  /** Writes before the barrier, and as many after it. */
  sides: number;
  analyzed: boolean;
}

const nic = (prefix: string) =>
  `/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/bench/providers/Microsoft.Network/networkInterfaces/${prefix}-`;

/** Issue 247. In a freshly migrated schema: a member-step barrier in
 * Environment peer with `sides` network interface writes after it, and as
 * many writes before it in Environment own. Without `analyzed` the tables
 * keep no statistics, as on a CI runner. */
export async function seedBarrierView(db: Kysely<Database>, s: BarrierView) {
  const tenant = randomUUID(),
    own = randomUUID(),
    peer = randomUUID(),
    actor = randomUUID();
  const version = 1;
  const barrier = "barrier:" + "5".repeat(32);
  if (!s.analyzed) {
    // Autovacuum must not gather statistics while the scenario runs.
    const { rows } = await sql<{
      name: string;
    }>`select tablename as name from pg_tables where schemaname=current_schema()`.execute(
      db,
    );
    for (const { name } of rows)
      await sql`alter table ${sql.id(name)} set (autovacuum_enabled=false)`.execute(
        db,
      );
  }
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
      values(${randomUUID()},${tenant},${actor},0,1)`.execute(trx);
    await sql`insert into rule_base_version values(${version})`.execute(trx);
    await sql`insert into version_commit(number,set_id,revision,edit_token,actor_name,description,ticket,engine_version,tool_path_review)
      select ${version},id,1,'bench','Bench','Deployment view','BENCH-247','test',jsonb_build_object('reviewKey',repeat('0',64))
      from change_set where tenant_id=${tenant}`.execute(trx);
    await sql`set constraints dispatch_arm immediate`.execute(trx);
    await sql`insert into arm_deployment(environment_id,version,status,prechecked,plan_version,settle_from)
      values(${own},${version},'running',true,${version},now()),(${peer},${version},'waiting',true,${version},now())`.execute(
      trx,
    );
  });
  // The writes before the barrier: confirmed when the barrier is, else
  // pending.
  await sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,dependencies,scopes,status,confirmed_at,succeeded_at)
    select ${own}::uuid,${version},'nic1:'||lower(r.id),i,r.id,'updateNic','[]','[]',
      case when ${s.held} then 'confirmed' else 'pending' end,
      case when ${s.held} then now()-interval '10 minutes' end,
      case when ${s.held} then now()-interval '10 minutes' end
    from generate_series(0,${s.sides - 1}) i
    cross join lateral (select ${nic("own")}::text||lpad(i::text,5,'0') id) r`.execute(
    db,
  );
  await sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,dependencies,scopes,status,confirmed_at,succeeded_at)
    select ${peer}::uuid,${version},${barrier},0,${barrier},'memberBarrier',
      jsonb_agg(jsonb_build_object('id','nic1:'||lower(r.id),'wait','succeeded','crossings','[]'::jsonb,'seconds',0,
        'peerEnvironment',${own}::text,'peerResource',lower(r.id),'peerTarget',jsonb_build_object('nicId',r.id,'asgs','[]'::jsonb)) order by i),
      '[]',case when ${s.held} then 'confirmed' else 'pending' end,
      case when ${s.held} then now()-interval '10 minutes' end,case when ${s.held} then now()-interval '10 minutes' end
    from generate_series(0,${s.sides - 1}) i
    cross join lateral (select ${nic("own")}::text||lpad(i::text,5,'0') id) r`.execute(
    db,
  );
  await sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,dependencies,scopes)
    select ${peer}::uuid,${version},'nic2:'||lower(r.id),i+1,r.id,'updateNic',
      jsonb_build_array(jsonb_build_object('id',${barrier}::text,'wait','settle','crossings','[]'::jsonb,'seconds',60)),'[]'
    from generate_series(0,${s.sides - 1}) i
    cross join lateral (select ${nic("peer")}::text||lpad(i::text,5,'0') id) r`.execute(
    db,
  );
  if (s.held) {
    await sql`insert into deployed_member(environment_id,kind,resource_id,value,arm_state,confirmed_at)
      select ${own}::uuid,'nic',r.id,jsonb_build_object('nicId',r.id,'asgs','[]'::jsonb),'{}',now()-interval '10 minutes'
      from generate_series(0,${s.sides - 1}) i
      cross join lateral (select ${nic("own")}::text||lpad(i::text,5,'0') id) r`.execute(
      db,
    );
    await sql`insert into resource_drift(environment_id,kind,resource_id,baseline,differences,detected_at,checked_at,source)
      values(${own},'nic',${(nic("own") + "00000").toLowerCase()},'{}','[]',now(),now(),'poll')`.execute(
      db,
    );
  }
  if (s.analyzed) await sql`analyze`.execute(db);
  return { tenant, own, peer, version, barrier };
}
