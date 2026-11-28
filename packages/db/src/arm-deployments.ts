import { sql, type Kysely } from "kysely";
import {
  armSecurityRules,
  type InventorySubnet,
  type PlanPolicy,
} from "@nsgfw/engine";
import {
  armWriteTimeoutMs,
  type ArmTarget,
  type ArmBaseline,
} from "@nsgfw/model/environments";
import type { ObservedSubnet } from "@nsgfw/model/inventory";
import type { Database } from "./index.js";
import { auditTransaction } from "./audit-log.js";
import { auditDeployment, type DeploymentChange } from "./deployment-audit.js";
import { prepareDeployment, publicationLock } from "./deployment-plan.js";

import { regionalWriteBudget } from "./write-budget.js";
import { deployedBaseline, type DeploymentPrecheck } from "./precheck.js";
import { withDeploymentLease, type LeaseGuard } from "./deployment-lease.js";

type Db = Kysely<Database>;
export interface ArmWrite {
  id: string;
  version: number;
  resource_id: string;
  region: string | null;
  kind: string;
  target: ArmTarget | null;
  status: "pending" | "inflight";
  accepted: boolean;
  recovering: boolean;
  operation: string | null;
  dispatchDeadline?: number;
  attempts: number;
  previous: ArmBaseline | null;
  superseded: boolean;
  expired: boolean;
  onboarding?: {
    pin?: InventorySubnet;
    observed?: ObservedSubnet;
    gateway: boolean;
    endpointIds: string[];
  };
}
export type WriteResult =
  | {
      status: "confirmed" | "failed" | "superseded";
      resolved?: boolean;
      reason?: string;
      observed?: ArmTarget | null;
    }
  | {
      status: "retry";
      delay: number;
      accepted?: boolean;
      operation?: string | null;
      resolved?: boolean;
      reason?: string;
      rejected?: boolean;
      cooldownMs?: number;
      deferred?: boolean;
    };
export type WritePermit =
  | { waitMs: number }
  | "unknownRegion"
  | "ready"
  | "superseded"
  | "busy"
  | "outsideEnvironment"
  | "uncertain";
type StartCheck = (
  ...args: Parameters<DeploymentPrecheck>
) => Promise<
  | string
  | null
  | { failure: string | null; denied: Map<string, string> }
  | { retryMs: number; reason: string }
>;
type Verify = (
  resource: string,
  target: ArmBaseline | null,
) => Promise<WriteResult>;
type Execute = (
  step: ArmWrite,
  start: (region?: string | null) => Promise<WritePermit>,
) => Promise<WriteResult>;
export async function dueArmDeployments(db: Db, tenant: string) {
  const { rows } = await sql<{
    id: string;
    tenant_id: string;
  }>`select e.id,e.tenant_id from environment e where e.tenant_id=${tenant} and
    not exists(select from arm_environment_lease l where l.environment_id=e.id and l.owner is not null and l.expires_at>clock_timestamp()) and
    (exists(select from arm_deployment d where d.environment_id=e.id and d.status in ('queued','running') and (d.precheck_due_at is null or d.precheck_due_at<=clock_timestamp()))
    or exists(select from arm_deployment_retry r where r.environment_id=e.id)
    or exists(select from arm_resource_write w where w.environment_id=e.id and w.status='inflight')) order by e.id`.execute(
    db,
  );
  return rows;
}
// A recovery worker can encounter a plan materialized before migration 022.
const writeRegion = sql<
  string | null
>`coalesce(w.region, w.target->>'location', s.arm_state->>'location',
  (select p->>'region' from version_translation v, lateral jsonb_array_elements(v.inventory->'subnets') p
   where w.kind='associateSubnet' and v.version=w.version and lower(p->>'id')=lower(w.resource_id) limit 1))`;

async function checkDeploymentStart(
  db: Db,
  tenant: string,
  env: string,
  guard: LeaseGuard,
  check: StartCheck,
) {
  const gate = await sql<{
    version: number;
    started: boolean;
  }>`select version,exists(select from arm_resource_write w where
      (w.environment_id,w.version)=(d.environment_id,d.version) and w.status in ('confirmed','inflight','uncertain'))
      and not exists(select from arm_resource_write w where (w.environment_id,w.version)=(d.environment_id,d.version)
        and w.precheck_denied and w.status='pending') started
    from arm_deployment d where environment_id=${env} and status='running'
    and not prechecked and (precheck_due_at is null or precheck_due_at<=clock_timestamp()) order by version desc limit 1`.execute(
    db,
  );
  const job = gate.rows[0];
  if (!job) return;

  const { rows: writes } = await sql<
    Pick<ArmWrite, "resource_id" | "region" | "kind"> & {
      arm_state: ArmTarget | null;
      value: Parameters<typeof deployedBaseline>[1];
    }
  >`select w.resource_id,${writeRegion} region,w.kind,s.arm_state,s.value
      from arm_resource_write w left join deployed_state s on s.environment_id=w.environment_id and lower(s.resource_id)=lower(w.resource_id)
      where w.environment_id=${env} and w.version=${job.version} and w.status='pending' order by w.position`.execute(
    db,
  );
  let decision: Awaited<ReturnType<StartCheck>>;
  try {
    // Existing pre-022 deployments can already have an accepted operation.
    // Reconcile it using the original lease protocol before any new plan.
    decision = job.started
      ? null
      : await check(
          writes.map((w) => ({
            environmentId: env,
            resourceId: w.resource_id,
            region: w.region,
            kind: w.kind,
            previous: deployedBaseline(w.arm_state, w.value),
          })),
          { stage: "deployment", version: job.version, environmentId: env },
        );
  } catch {
    decision = "Deployment pre-check unavailable.";
  }
  await auditTransaction(db, async (trx, record) => {
    await publicationLock.execute(trx);
    await guard(trx);
    if (decision && typeof decision === "object" && "retryMs" in decision) {
      await sql`update arm_deployment set precheck_due_at=clock_timestamp()+${Math.max(250, decision.retryMs)}::float8*interval '1 millisecond',error=${decision.reason}
        where environment_id=${env} and version=${job.version} and status='running'`.execute(
        trx,
      );
      return;
    }
    const failure =
      typeof decision === "object" && decision ? decision.failure : decision;
    const result =
      await sql<DeploymentChange>`update arm_deployment set precheck_due_at=null,prechecked=${failure === null},status=${failure === null ? "running" : "failed"},error=${failure}
        where environment_id=${env} and version=${job.version} and status='running' and not exists
        (select from arm_deployment where environment_id=${env} and version>${job.version})
        returning environment_id,version,status,error`.execute(trx);
    if (result.rows.length && decision && typeof decision === "object") {
      if (!failure)
        await sql`update arm_resource_write set precheck_denied=false where environment_id=${env} and version=${job.version} and status='pending' and precheck_denied`.execute(
          trx,
        );
      if (decision.denied.size) {
        const denied = Array.from(decision.denied, ([id, reason]) => ({
          id,
          reason,
        }));
        const { rows } = await sql<{
          id: string;
          kind: string;
          scopes: string[];
          error: string;
        }>`update arm_resource_write w set status='failed',precheck_denied=true,error=d.reason
          from jsonb_to_recordset(${JSON.stringify(denied)}::jsonb) d(id text,reason text)
          where w.environment_id=${env} and w.version=${job.version} and w.status='pending' and w.resource_id=d.id
          returning w.resource_id id,w.kind,w.scopes,w.error`.execute(trx);
        await auditDeployment(
          trx,
          record,
          tenant,
          rows.map(({ error, ...resource }) => ({
            environment_id: env,
            version: job.version,
            status: "failed",
            error,
            resource,
          })),
        );
      }
    }
    if (failure) await auditDeployment(trx, record, tenant, result.rows);
  });
}

async function runWrites(
  db: Db,
  tenant: string,
  env: string,
  execute: Execute,
  verify: Verify,
  guard: LeaseGuard,
  check: StartCheck,
) {
  await prepareDeployment(db, tenant, env, guard);
  await checkDeploymentStart(db, tenant, env, guard, check);
  const reserve = regionalWriteBudget();

  const { rows } = await sql<
    ArmWrite & {
      engine_value: unknown;
      scopes: string[];
      previous_id: string | null;
      has_prior: boolean;
      legacy_policy: PlanPolicy | null;
    }
  >`select w.id,w.version,w.resource_id,${writeRegion} region,w.kind,w.target,w.status,w.accepted,w.recovering,
    w.operation,w.attempts,w.engine_value,w.scopes,coalesce(w.retry_started_at<=clock_timestamp()-interval '30 minutes',false) expired, d.status='superseded' or exists(select from arm_deployment n where n.environment_id=w.environment_id and n.version>w.version) as superseded,
    case when s.kind='nsg' and s.arm_state is null then s.value end as legacy_policy,s.resource_id as previous_id,s.resource_id is not null as has_prior, coalesce(s.arm_state,case when s.kind='subnet' then jsonb_build_object('kind','subnet','nsgId',s.value->'nsgId') end) as previous
    from arm_resource_write w join arm_deployment d using(environment_id,version)
    left join deployed_state s on s.environment_id=w.environment_id and lower(s.resource_id)=lower(w.resource_id)
    where w.environment_id=${env} and (w.status='inflight' or (w.status='pending' and d.status='running' and d.prechecked))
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
    let attempt:
      { close: (trx: Db, cooldown: number) => Promise<void> } | undefined;
    const start = async (region = step.region) => {
      const permit = await auditTransaction(db, async (trx, record) => {
        await publicationLock.execute(trx);
        await guard(trx);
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
        // An expired operation still owns the resource and, for subnet PUTs,
        // its VNet. Other writes with satisfied dependencies can finish.
        const active = await sql<{
          status: string;
        }>`select status from arm_resource_write where (version,id)<>(${step.version},${step.id})
          and status in ('inflight','uncertain') and (
            lower(resource_id)=lower(${step.resource_id})
            or (kind='associateSubnet' and ${step.kind}='associateSubnet'
            and split_part(lower(resource_id),'/subnets/',1)=split_part(lower(${step.resource_id}),'/subnets/',1)))
          order by status desc limit 1`.execute(trx);
        if (active.rows[0]?.status === "uncertain") return "uncertain" as const;
        if (active.rows.length) return "busy" as const;
        const subscription = step.resource_id.split("/")[2];
        if (!subscription || !region || !/^[a-z0-9]+$/i.test(region))
          return "unknownRegion" as const;
        const reservation = await reserve(trx, subscription, region, {
          environment: env,
          version: step.version,
          id: step.id,
        });
        if (reservation.waitMs !== undefined)
          return { waitMs: reservation.waitMs };
        attempt = reservation;
        await sql`update arm_resource_write set region=${region},status='inflight',recovering=false,retry_started_at=case when recovering then clock_timestamp() else coalesce(retry_started_at,clock_timestamp()) end,accepted=false,operation=null where ${where}`.execute(
          trx,
        );
        await auditDeployment(trx, record, tenant, [event("sending")]);
        return "ready" as const;
      });
      // Audit delivery may have blocked after the intent committed. Check
      // ownership again immediately before returning the network permit.
      if (permit === "ready") {
        step.dispatchDeadline = performance.now() + armWriteTimeoutMs;
        await guard(db);
        if (step.recovering) step.expired = false;
      }
      return permit;
    };
    // Before 013c an adopted NSG carried its policy rows but no tool markers.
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
    if (
      step.target?.kind === "subnet" &&
      step.previous?.kind === "subnet" &&
      step.previous.nsgId === null
    ) {
      const { inventory } = await db
        .selectFrom("version_translation")
        .select("inventory")
        .where("version", "=", step.version)
        .executeTakeFirstOrThrow();
      const facts = await db
        .selectFrom("network_observation")
        .select("snapshot")
        .where("environment_id", "=", env)
        .where("complete", "=", true)
        .where(
          "observed_at",
          ">",
          sql<Date>`clock_timestamp()-interval '24 hours'`,
        )
        .where("next_read_at", ">", sql<Date>`clock_timestamp()`)
        .executeTakeFirst();
      const id = step.resource_id.toLowerCase();
      const pin = inventory.subnets?.find((s) => s.id.toLowerCase() === id);
      const observed = facts?.snapshot?.subnets.find(
        (s) => s.id.toLowerCase() === id,
      );
      step.onboarding = {
        ...(pin && { pin }),
        ...(observed && { observed }),
        gateway: inventory.applicationGatewayV2SubnetIds.some(
          (s) => s.toLowerCase() === id,
        ),
        endpointIds:
          facts?.snapshot?.privateEndpoints
            .filter((e) => e.subnetId.toLowerCase() === id)
            .map((e) => e.id) ?? [],
      };
    }
    const outcome: WriteResult =
      step.has_prior && !step.previous
        ? ({ status: "failed", reason: "Unverified NSG baseline." } as const)
        : await execute(step, start);
    await auditTransaction(db, async (trx, record) => {
      await publicationLock.execute(trx);
      await guard(trx);
      if (attempt)
        await attempt.close(
          trx,
          outcome.status === "retry" ? (outcome.cooldownMs ?? 0) : 0,
        );
      if (outcome.status === "retry") {
        const attempts = step.attempts + (outcome.deferred ? 0 : 1);
        const busy = outcome.deferred && step.status === "pending";
        if (busy || !step.expired || (outcome.deferred && step.recovering)) {
          const backoff =
            outcome.accepted || outcome.deferred
              ? 0
              : Math.min(30_000, 250 * 2 ** Math.min(step.attempts, 7));
          await sql`update arm_resource_write set attempts=${attempts},retry_started_at=case when ${busy === true} then retry_started_at else coalesce(retry_started_at,clock_timestamp()) end,error=${outcome.reason ?? null},
            status=case when ${outcome.rejected ?? false} then 'pending' else status end,
            accepted=coalesce(${outcome.accepted ?? null},accepted),operation=coalesce(${outcome.operation ?? null},operation),
            due_at=clock_timestamp()+${Math.max(backoff, outcome.delay)}::float8*interval '1 millisecond' where ${where}`.execute(
            trx,
          );
          if (outcome.rejected)
            await auditDeployment(trx, record, tenant, [
              event("retry", outcome.reason),
            ]);
          return;
        }
      }
      // An expired or unreadable accepted operation can still change Azure.
      // Keep its resource fenced even after the deployment reports failure.
      const status =
        (outcome.status === "retry" || outcome.status === "failed") &&
        (step.status === "inflight" || !!attempt) &&
        !outcome.resolved
          ? "uncertain"
          : outcome.status === "retry"
            ? "failed"
            : outcome.status;
      const reason =
        outcome.status === "retry"
          ? ("ARM retry timed out. " + (outcome.reason ?? "")).trim()
          : outcome.reason;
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
        error=${reason ?? null} where ${where}`.execute(trx);
      await auditDeployment(trx, record, tenant, [event(status, reason)]);
    });
  }
  // Fail local descendants, while cross-Environment dependencies remain waiting.
  await db.transaction().execute(async (trx) => {
    await guard(trx);
    await sql`with recursive blocked(version,id) as (
    select version,id from arm_resource_write where environment_id=${env} and status in ('failed','uncertain')
    union select w.version,w.id from arm_resource_write w join blocked b on b.version=w.version
      and w.dependencies @> jsonb_build_array(jsonb_build_object('id',b.id))
      where w.environment_id=${env} and w.status='pending'
  ) update arm_resource_write w set status='failed',error='Dependency failed.'
    from blocked b where (w.version,w.id)=(b.version,b.id) and w.status='pending'`.execute(
      trx,
    );
  });
  const { rows: ready } = await sql<{
    version: number;
    failure: string | null;
    expired: boolean;
  }>`select version,
    (select coalesce(w.error,'ARM write failed.') from arm_resource_write w where (w.environment_id,w.version)=(d.environment_id,d.version) and w.status in ('failed','uncertain') order by w.position limit 1) failure,
    verify_started_at < clock_timestamp()-interval '30 minutes' expired from arm_deployment d
    where environment_id=${env} and status='running' and prechecked and coalesce(verify_due_at,now())<=clock_timestamp()
    and not exists(select from arm_resource_write w where (w.environment_id,w.version)=(d.environment_id,d.version)
    and w.status in ('inflight','pending'))`.execute(db);
  for (const job of ready) {
    let result: WriteResult = job.failure
      ? { status: "failed", reason: job.failure }
      : { status: "confirmed" };
    if (!job.failure) {
      // Check the entire Environment in one pass. A retry repeats every GET.
      const { rows: targets } = await sql<{
        resource_id: string;
        target: ArmBaseline | null;
        policy: PlanPolicy | null;
      }>`
        select resource_id, coalesce(arm_state, case when kind='subnet' then jsonb_build_object('kind','subnet','nsgId',value->'nsgId') end) target,
          case when kind='nsg' and arm_state is null then value end policy from deployed_state where environment_id=${env} and coalesce(value->>'managed','true')<>'false'
        union all select resource_id,null,null from arm_resource_write where environment_id=${env} and version=${job.version} and target is null and status='confirmed'`.execute(
        db,
      );
      for (const item of targets) {
        const target = item.policy
          ? {
              kind: "adoptedNsg" as const,
              rules: armSecurityRules(item.policy),
            }
          : item.target;
        result = await verify(item.resource_id, target);
        if (result.status !== "confirmed") {
          result.reason =
            item.resource_id +
            ": " +
            (result.reason ?? "Readback unavailable.");
          break;
        }
      }
    }
    if (result.status === "retry" && !job.expired) {
      await db.transaction().execute(async (trx) => {
        await guard(trx);
        await sql`update arm_deployment set verify_started_at=coalesce(verify_started_at,clock_timestamp()),
        verify_due_at=clock_timestamp()+${Math.max(250, result.delay)}::float8*interval '1 millisecond',
        error=${result.reason ?? null} where environment_id=${env} and version=${job.version} and status='running'`.execute(
          trx,
        );
      });
    } else {
      await auditTransaction(db, async (trx, record) => {
        await publicationLock.execute(trx);
        await guard(trx);
        const completed =
          await sql<DeploymentChange>`update arm_deployment d set status=case when exists(select from arm_deployment n where n.environment_id=d.environment_id and n.version>d.version) then 'superseded'
        else ${result.status === "confirmed" ? "deployed" : "failed"} end,error=${result.reason ?? null}
        where environment_id=${env} and version=${job.version} and status='running' returning environment_id,version,status,error`.execute(
            trx,
          );
        await auditDeployment(trx, record, tenant, completed.rows);
      });
    }
  }
}
export async function runArmDeployment(
  db: Db,
  tenant: string,
  env: string,
  execute: Execute,
  verify: Verify,
  check: StartCheck,
  leaseMs?: number,
) {
  return withDeploymentLease(
    db,
    tenant,
    env,
    (conn, guard) =>
      runWrites(conn, tenant, env, execute, verify, guard, check),
    leaseMs,
  );
}
