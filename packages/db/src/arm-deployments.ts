import { sql, type Kysely } from "kysely";
import { armSecurityRules, type PlanPolicy } from "@nsgfw/engine";
import type { ArmTarget, ArmBaseline } from "@nsgfw/model/environments";
import type { Database } from "./index.js";
import { auditTransaction } from "./audit-log.js";
import { auditDeployment, type DeploymentChange } from "./deployment-audit.js";
import { prepareDeployment, publicationLock } from "./deployment-plan.js";

type Db = Kysely<Database>;
export interface ArmWrite {
  id: string;
  version: number;
  resource_id: string;
  kind: string;
  target: ArmTarget | null;
  status: "pending" | "inflight";
  accepted: boolean;
  operation: string | null;
  attempts: number;
  readbacks: number;
  previous: ArmBaseline | null;
  superseded: boolean;
}
export type WriteResult =
  | {
      status: "confirmed" | "failed" | "superseded";
      reason?: string;
      observed?: ArmTarget | null;
    }
  | {
      status: "retry";
      delay: number;
      accepted?: boolean;
      operation?: string | null;
      reason?: string;
      rejected?: boolean;
      deferred?: boolean;
      staleReadback?: boolean;
    };
export type WritePermit =
  "ready" | "superseded" | "busy" | "outsideEnvironment";
type Execute = (
  step: ArmWrite,
  start: () => Promise<WritePermit>,
) => Promise<WriteResult>;
export async function dueArmDeployments(db: Db, tenant: string) {
  const { rows } = await sql<{
    id: string;
    tenant_id: string;
  }>`select e.id,e.tenant_id from environment e where e.tenant_id=${tenant} and
    (exists(select from arm_deployment d where d.environment_id=e.id and d.status in ('queued','running'))
    or exists(select from arm_resource_write w where w.environment_id=e.id and w.status='inflight')) order by e.id`.execute(
    db,
  );
  return rows;
}
async function runWrites(
  db: Db,
  tenant: string,
  env: string,
  execute: Execute,
) {
  await prepareDeployment(db, tenant, env);
  const { rows } = await sql<
    ArmWrite & {
      engine_value: unknown;
      scopes: string[];
      previous_id: string | null;
      has_prior: boolean;
      legacy_policy: PlanPolicy | null;
    }
  >`select w.*, d.status='superseded' or exists(select from arm_deployment n where n.environment_id=w.environment_id and n.version>w.version) as superseded,
    case when s.kind='nsg' and s.arm_state is null then s.value end as legacy_policy,s.resource_id as previous_id,s.resource_id is not null as has_prior, coalesce(s.arm_state,case when s.kind='subnet' then jsonb_build_object('kind','subnet','nsgId',s.value->'nsgId') end) as previous
    from arm_resource_write w join arm_deployment d using(environment_id,version)
    left join deployed_state s on s.environment_id=w.environment_id and lower(s.resource_id)=lower(w.resource_id)
    where w.environment_id=${env} and (w.status='inflight' or (w.status='pending' and d.status='running'))
    and (w.due_at<=clock_timestamp() or (w.status='inflight' and not w.accepted and exists(select from arm_deployment n where n.environment_id=w.environment_id and n.version>w.version))) order by version,position`.execute(
    db,
  );
  for (const step of rows) {
    // Dependencies may be completed by another Environment between two writes.
    const { rows: blocked } = await sql`select from arm_resource_write w,
      lateral jsonb_to_recordset(w.dependencies) dep(id text,seconds int)
      left join arm_resource_write prior on prior.id=dep.id and prior.version=${step.version}
      where (w.version,w.id)=(${step.version},${step.id}) and
        (prior.confirmed_at is null or prior.confirmed_at+dep.seconds*interval '1 second'>clock_timestamp()) limit 1`.execute(
      db,
    );
    if (blocked.length) continue;
    const where = sql`version=${step.version} and id=${step.id}`;
    const event = (status: string, error?: string): DeploymentChange => ({
      environment_id: env,
      version: step.version,
      status,
      error: error ?? null,
      resource: { id: step.resource_id, kind: step.kind, scopes: step.scopes },
    });
    // Persist intent BEFORE sending. A process may die after Azure accepts it.
    const start = () =>
      auditTransaction(db, async (trx, record) => {
        await publicationLock.execute(trx);
        const newer =
          await sql`select from arm_deployment where environment_id=${env} and version>${step.version} limit 1`.execute(
            trx,
          );
        if (newer.rows.length) return "superseded" as const;
        const membership =
          await sql`select from environment_member m join environment e on m.environment_id=e.id where e.id=${env} and e.tenant_id=${tenant}
          and e.inventory='verified' and m.resource=${step.resource_id.split("/").slice(0, 3).join("/").toLowerCase()}`.execute(
            trx,
          );
        if (!membership.rows.length) return "outsideEnvironment" as const;
        // One unresolved ARM operation per Environment also serializes subnet writes within its VNets.
        const active =
          await sql`select from arm_resource_write where environment_id=${env} and status='inflight' and (version,id)<>(${step.version},${step.id}) limit 1`.execute(
            trx,
          );
        if (active.rows.length) return "busy" as const;
        // Pace the documented 500 writes / 5 minutes across all regions of a subscription.
        const permit =
          await sql`insert into arm_write_budget(subscription,available_at) values(${step.resource_id.split("/")[2]?.toLowerCase()},clock_timestamp()+interval '600 milliseconds')
        on conflict(subscription) do update set available_at=excluded.available_at where arm_write_budget.available_at<=clock_timestamp() returning subscription`.execute(
            trx,
          );
        if (!permit.rows.length) return "busy" as const;
        await sql`update arm_resource_write set status='inflight',accepted=false,operation=null,readbacks=0 where ${where}`.execute(
          trx,
        );
        await auditDeployment(trx, record, tenant, [event("sending")]);
        return "ready" as const;
      });
    // Before 012c an adopted NSG carried its policy rows but no tool markers.
    if (step.legacy_policy) {
      try {
        step.previous = {
          kind: "adoptedNsg",
          rules: armSecurityRules(step.legacy_policy),
        };
      } catch {
        step.previous = null;
      }
    }
    const outcome =
      step.has_prior && !step.previous
        ? ({ status: "failed", reason: "Unverified NSG baseline." } as const)
        : await execute(step, start);
    await auditTransaction(db, async (trx, record) => {
      if (outcome.status === "retry") {
        const attempts = step.attempts + (outcome.deferred ? 0 : 1);
        if (attempts < 60 || outcome.accepted || outcome.deferred) {
          await sql`update arm_resource_write set attempts=${attempts},readbacks=readbacks+${outcome.staleReadback ? 1 : 0},error=${outcome.reason ?? null},
            status=case when ${outcome.rejected ?? false} then 'pending' else status end,
            accepted=coalesce(${outcome.accepted ?? null},accepted),operation=coalesce(${outcome.operation ?? null},operation),
            due_at=clock_timestamp()+${Math.max(0, outcome.delay)}::float8*interval '1 millisecond' where ${where}`.execute(
            trx,
          );
          if (outcome.rejected)
            await auditDeployment(trx, record, tenant, [
              event("retry", outcome.reason),
            ]);
          return;
        }
      }
      const status = outcome.status === "retry" ? "failed" : outcome.status;
      if (outcome.status === "confirmed") {
        const kind = step.kind === "associateSubnet" ? "subnet" : "nsg";
        if (step.target)
          await sql`insert into deployed_state(environment_id,kind,resource_id,value,arm_state)
          values(${env},${kind},${step.previous_id ?? step.resource_id},${JSON.stringify(step.engine_value)}::jsonb,${JSON.stringify(outcome.observed ?? step.target)}::jsonb)
          on conflict(environment_id,kind,resource_id) do update set value=excluded.value,arm_state=excluded.arm_state`.execute(
            trx,
          );
        else
          await sql`delete from deployed_state where environment_id=${env} and kind=${kind} and lower(resource_id)=lower(${step.resource_id})`.execute(
            trx,
          );
      }
      await sql`update arm_resource_write set status=${status},confirmed_at=case when ${status}='confirmed' then clock_timestamp() end,
        error=${outcome.reason ?? null} where ${where}`.execute(trx);
      await auditDeployment(trx, record, tenant, [
        event(status, outcome.reason),
      ]);
    });
  }
  // Fail local descendants, while cross-Environment dependencies remain waiting.
  await sql`with recursive blocked(version,id) as (
    select version,id from arm_resource_write where environment_id=${env} and status='failed'
    union select w.version,w.id from arm_resource_write w join blocked b on b.version=w.version
      and w.dependencies @> jsonb_build_array(jsonb_build_object('id',b.id))
      where w.environment_id=${env} and w.status='pending'
  ) update arm_resource_write w set status='failed',error='Dependency failed.'
    from blocked b where (w.version,w.id)=(b.version,b.id) and w.status='pending'`.execute(
    db,
  );
  await auditTransaction(db, async (trx, record) => {
    const completed =
      await sql<DeploymentChange>`update arm_deployment d set status=case when exists(select from arm_deployment n where n.environment_id=d.environment_id and n.version>d.version) then 'superseded' when exists(select from arm_resource_write w where (w.environment_id,w.version)=(d.environment_id,d.version) and w.status='failed') then 'failed' else 'deployed' end
    where environment_id=${env} and status='running' and not exists(select from arm_resource_write w where (w.environment_id,w.version)=(d.environment_id,d.version)
    and w.status in ('inflight','pending')) returning environment_id,version,status,error`.execute(
        trx,
      );
    await auditDeployment(trx, record, tenant, completed.rows);
  });
}
export async function runArmDeployment(
  db: Db,
  tenant: string,
  env: string,
  execute: Execute,
) {
  // Session leases release automatically if the worker loses its connection.
  return db.connection().execute(async (conn) => {
    const {
      rows: [lock],
    } = await sql<{
      locked: boolean;
    }>`select pg_try_advisory_lock(69,hashtext(id::text)) locked from environment where id=${env} and tenant_id=${tenant}`.execute(
      conn,
    );
    if (!lock?.locked) return;
    try {
      await runWrites(conn, tenant, env, execute);
    } finally {
      await sql`select pg_advisory_unlock(69,hashtext(${env}::uuid::text))`.execute(
        conn,
      );
    }
  });
}
