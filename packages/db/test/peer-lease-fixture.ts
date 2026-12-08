import { randomUUID } from "node:crypto";
import { sql, type Kysely } from "kysely";
import type { Database } from "../src/index.js";

// The Deployments of the peer lease benchmark (issues 235 and 250) and of the
// test that keeps its checks linear when one Deployment is much larger than
// the others.
export const skewVersions = 20;

export interface Scenario {
  name: string;
  /** Confirmed, and held again by Drift on the first write before it. */
  held: boolean;
  befores: number;
  afters: number;
  /** Older writes of the same interfaces in own. */
  history: number;
  /** Running, with a write that failed: the worker's sweep, not the lease. */
  running?: { failed: boolean };
  /** 200 other Environments with 19 deployed Versions of ten writes each. */
  skew?: boolean;
  /** Waiting Deployments, each in its own Environment with its own barrier
   * and `afters` writes after it; the scheduler's whole query is measured. */
  waiting?: number;
  /** Analyze after seeding; without, autovacuum is off for the schema. */
  statistics: boolean;
}

export const nic = (prefix: string, i: number) =>
  `/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/bench/providers/Microsoft.Network/networkInterfaces/${prefix}-${String(i).padStart(5, "0")}`;

export async function seed(db: Kysely<Database>, s: Scenario) {
  const tenant = randomUUID(),
    own = randomUUID(),
    actor = randomUUID();
  const peers = Array.from({ length: s.waiting ?? 1 }, () => randomUUID());
  const peer = peers[0] ?? "";
  const others = Array.from({ length: s.skew ? 200 : 0 }, () => randomUUID());
  const older = Math.ceil(s.history / s.befores);
  const version = Math.max(older + 1, s.skew ? skewVersions : 1);
  if (!s.statistics)
    await sql`do $$ declare t record; begin
      for t in select tablename from pg_tables where schemaname=current_schema() loop
        execute format('alter table %I set (autovacuum_enabled=false)',t.tablename);
      end loop; end $$`.execute(db);
  await sql`update instance_recovery set checked_at=clock_timestamp(),check_pending=false`.execute(
    db,
  );
  await sql`insert into environment(id,tenant_id,name,scope,deployment_mode,nsg_pattern,resource_group_pattern,inventory,checked_at,next_check_at)
    select id,${tenant},name,'{}','ARM','test','test','verified',now(),now() from (
      select ${own}::uuid id,'Own' as name
      union all select id,'Peer '||n from unnest(${peers}::uuid[]) with ordinality p(id,n)
      union all select id,'Other '||n from unnest(${others}::uuid[]) with ordinality o(id,n)) e`.execute(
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
      union all select p.id,${version},${s.running ? "running" : "waiting"},true,${version},now() from unnest(${peers}::uuid[]) p(id)
      union all select o.id,n,'deployed',true,n,now() from unnest(${others}::uuid[]) o(id) cross join generate_series(1,${version - 1}) n`.execute(
      trx,
    );
  });
  // The small Deployments of the other Environments: ten confirmed writes
  // each, every one after the one before it.
  await sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,dependencies,scopes,status,confirmed_at,succeeded_at)
    select o.id,v,'nic2:other-'||o.n||'-'||i,i,'other-'||o.n||'-'||i,'updateNic',
      case when i=0 then '[]'::jsonb else jsonb_build_array(jsonb_build_object('id','nic2:other-'||o.n||'-'||(i-1),'wait','settle','crossings','[]'::jsonb,'seconds',10)) end,
      '[]','confirmed',now()-interval '1 day',now()-interval '1 day'
    from unnest(${others}::uuid[]) with ordinality o(id,n) cross join generate_series(1,${version - 1}) v cross join generate_series(0,9) i`.execute(
    db,
  );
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
  // One barrier per waiting Environment, each after the same writes of own.
  await sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,dependencies,scopes,status,confirmed_at,succeeded_at)
    select p.id,${version},'barrier:'||lpad(p.n::text,32,'0'),0,'barrier:'||lpad(p.n::text,32,'0'),'memberBarrier',b.dependencies,
      '[]',case when ${s.held} then 'confirmed' else 'pending' end,
      case when ${s.held} then now()-interval '10 minutes' end,case when ${s.held} then now()-interval '10 minutes' end
    from unnest(${peers}::uuid[]) with ordinality p(id,n)
    cross join (select jsonb_agg(jsonb_build_object('id','nic1:'||lower(r.id),'wait','succeeded','crossings','[]'::jsonb,'seconds',0,
        'peerEnvironment',${own}::text,'peerResource',lower(r.id),'peerTarget',jsonb_build_object('nicId',r.id,'asgs','[]'::jsonb)) order by i) dependencies
      from generate_series(0,${s.befores - 1}) i
      cross join lateral (select ${nic("own", 0).slice(0, -5)}::text||lpad(i::text,5,'0') id) r) b`.execute(
    db,
  );
  await sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,dependencies,scopes)
    select p.id,${version},'nic2:'||lower(r.id),i+1,r.id,'updateNic',
      jsonb_build_array(jsonb_build_object('id','barrier:'||lpad(p.n::text,32,'0'),'wait','settle','crossings','[]'::jsonb,'seconds',60)),'[]'
    from unnest(${peers}::uuid[]) with ordinality p(id,n) cross join generate_series(0,${s.afters - 1}) i
    cross join lateral (select ${nic("peer", 0).slice(0, -6)}::text||p.n||'-'||lpad(i::text,5,'0') id) r`.execute(
    db,
  );
  // A write of peer independent of the barrier, failed.
  if (s.running?.failed)
    await sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,dependencies,scopes,status,error)
      values(${peer},${version},${"nic1:" + nic("failed", 0).toLowerCase()},${s.afters + 1},${nic("failed", 0)},'updateNic','[]','[]','failed','ARM write failed.')`.execute(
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
  if (s.statistics) await sql`analyze`.execute(db);
  return { tenant, own, peer, peers, version };
}
