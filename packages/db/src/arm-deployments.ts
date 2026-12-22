import { lockAccess } from "./access.js";
import type { AccessActor } from "./access.js";
import {
  dispatchOverwrites,
  overwriteStillAllowed,
} from "./drift-overwrite.js";
import type { DriftDifference } from "@nsgfw/model/deployments";
import { sql, type Kysely, type RawBuilder } from "kysely";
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
import type { ObservedSubnet, ObservedNsg } from "@nsgfw/model/inventory";
import type { Database } from "./index.js";
import { auditTransaction } from "./audit-log.js";
import { auditDeployment, type DeploymentChange } from "./deployment-audit.js";
import { recoveryStatus } from "./instance-recovery.js";
import { retiredSubnetDeleted } from "./inventory-flags.js";
import {
  closingWrites,
  hasDeploymentPlan,
  prepareDeployment,
  publicationLock,
} from "./deployment-plan.js";
import {
  armBaseline,
  deployedArmCheckpoint,
  managedDeployedResource,
  type DeployedArmCheckpoint,
} from "./deployed-arm-checkpoint.js";
import {
  armWriteWaits,
  confirmMemberBarriers,
  failureEndsWork,
  heldMemberBarriers,
  memberBarrier,
  onlyPeerWork,
  peerTargetMoved,
  pendingPeerReplan,
} from "./arm-write-waits.js";

import { regionalWriteBudget } from "./write-budget.js";
import { deployedBaseline, type DeploymentPrecheck } from "./precheck.js";
import { withDeploymentLease, type LeaseGuard } from "./deployment-lease.js";
import { memberStepsRequired } from "./deployment-managed-asg.js";
import { adoptionKept } from "./terraform-drift.js";
import { readableMember } from "./deployment-members.js";
import { scaleSetNicRow } from "./scale-set.js";

type Db = Kysely<Database>;
export interface ArmWorkerClock {
  startedAt?: string;
}
const processClock: ArmWorkerClock = {};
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
  overwriteActor?: AccessActor | null;
  recoveryActor?: (AccessActor & { recoverySince?: string }) | null;
  overwrite?: DriftDifference[] | null;
  /** Azure differences that the Version's Adopt takes; nothing else may differ. */
  adopted?: DriftDifference[] | null;
  /** The reviewed Deployed checkpoint, and whether this write completes the
   * Overwrite. A membership Overwrite closes before it opens (ADR 0024). */
  overwriteBaseline?: ArmBaseline | null;
  overwriteFinal?: boolean;
  superseded: boolean;
  expired: boolean;
  readOnlyProbe?: boolean;
  observationStamp?: string;
  sourcePolicy?: { id: string; baseline: ArmBaseline | null };
  onboarding?: {
    subnetId: string;
    nsgId: string | null;
    pin?: InventorySubnet;
    source?: ObservedNsg;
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
      recheck?: boolean;
      cooldownMs?: number;
      deferred?: boolean;
    };
export type WritePermit =
  | { waitMs: number }
  | "precheckRequired"
  | "inventoryChanged"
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
  succeeded: () => Promise<void>,
) => Promise<WriteResult>;
/** The waiting Deployments of the tenant, in Environments whose lease no
 * other worker holds, found first (offset 0 keeps that step apart): a filter
 * within the scan of the Environments was counted once for each Deployment
 * of each Environment (issue 235). */
const waitingDeployments = (
  tenant: string,
) => sql`(select d.* from arm_deployment d
  join environment e on e.id=d.environment_id
  where e.tenant_id=${tenant} and e.deployment_mode='ARM' and d.status='waiting'
    and not exists(select from arm_environment_lease l where l.environment_id=e.id and l.owner is not null and l.expires_at>clock_timestamp())
  offset 0) d`;
const replanDue = (tenant: string) => sql`(d.replan_hold is not null
  or d.plan_version < (select max(c.number) from version_commit c join change_set s on s.id=c.set_id where s.tenant_id=${tenant}))`;

/** The ARM Environments of the tenant that have work for a worker, apart
 * from waiting Deployments that only the peer lease check can make due
 * (peerLeaseChecksQuery). */
export function dueArmDeploymentsQuery(tenant: string) {
  return sql<{
    id: string;
    tenant_id: string;
  }>`with waiting as materialized (
      select d.environment_id from ${waitingDeployments(tenant)} where not ${pendingPeerReplan} and ${replanDue(tenant)}
    ) select e.id,e.tenant_id from environment e where e.tenant_id=${tenant} and e.deployment_mode='ARM' and
    not exists(select from arm_environment_lease l where l.environment_id=e.id and l.owner is not null and l.expires_at>clock_timestamp()) and
    (exists(select from arm_deployment d where d.environment_id=e.id and d.status in ('queued','running') and (d.precheck_due_at is null or d.precheck_due_at<=clock_timestamp()))
    or exists(select from drift_overwrite q where q.environment_id=e.id and not q.consumed)
    or e.id in (select environment_id from waiting)
    or exists(select from arm_deployment d join arm_resource_write w using(environment_id,version)
      where d.environment_id=e.id and d.status='failed' and w.status='uncertain'
      and not exists(select from arm_deployment n where n.environment_id=e.id and n.version>d.version)
      and exists(select from version_commit c join change_set s on s.id=c.set_id where s.tenant_id=e.tenant_id
        and c.number>coalesce(w.rechecked_for,d.version)))
    or exists(select from arm_deployment_retry r where r.environment_id=e.id)
    or exists(select from arm_deployment d where d.environment_id=e.id and d.status='failed' and d.error=${memberStepsRequired}
      and not d.member_steps_planned and not exists(select from arm_deployment n where n.environment_id=e.id and n.version>d.version))
    or exists(select from arm_resource_write w where w.environment_id=e.id and (w.status='inflight' or (w.status='pending' and w.id like 'overwrite/%')))) order by e.id`;
}
/** The waiting Deployments that only the peer lease check can make due:
 * neither a replan nor a newer Version is due for them. */
export function peerLeaseChecksQuery(tenant: string) {
  return sql<{
    id: string;
    version: number;
  }>`select d.environment_id as id,d.version from ${waitingDeployments(tenant)}
    where not ${pendingPeerReplan} and ${replanDue(tenant)} is not true order by d.environment_id,d.version`;
}

/** Whether waiting Deployment (environmentId, version) has work of its own,
 * one statement for each such Deployment. The check costs about as much as
 * reading the writes of the Deployment, and in one statement for all waiting
 * Deployments the plan cost added up over all their writes: from about
 * 10,000 waiting writes PostgreSQL compiled it with JIT on every tick, 2.8 s
 * for 100 Deployments of 2,000 writes each (issue 250). */
export function localWorkQuery(
  tenant: string,
  environmentId: string,
  version: number,
) {
  return sql<{
    due: boolean;
  }>`select not ${onlyPeerWork(tenant)} as due from arm_deployment d
    join environment e on e.id=d.environment_id
    where (d.environment_id,d.version)=(${environmentId},${version})
      and d.status='waiting' and e.tenant_id=${tenant} and e.deployment_mode='ARM'`;
}

export async function dueArmDeployments(db: Db, tenant: string) {
  const { rows } = await dueArmDeploymentsQuery(tenant).execute(db);
  const { rows: moved } = await peerTargetMovedQuery(tenant).execute(db);
  const due = new Map([...rows, ...moved].map((e) => [e.id, e]));
  const { rows: checks } = await peerLeaseChecksQuery(tenant).execute(db);
  for (const { id, version } of checks) {
    if (due.has(id)) continue;
    const {
      rows: [work],
    } = await localWorkQuery(tenant, id, version).execute(db);
    if (work?.due) due.set(id, { id, tenant_id: tenant });
  }
  return [...due.values()].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
}
/** The ARM Environments of the tenant with a waiting Deployment that plans
 * again for another target in another Environment (issue 245). A query of
 * its own: inside the correlated OR of dueArmDeployments, the check raised
 * the plan cost past jit_above_cost. */
export function peerTargetMovedQuery(tenant: string) {
  return sql<{
    id: string;
    tenant_id: string;
  }>`select e.id,e.tenant_id from environment e where e.tenant_id=${tenant} and e.deployment_mode='ARM' and
    not exists(select from arm_environment_lease l where l.environment_id=e.id and l.owner is not null and l.expires_at>clock_timestamp()) and
    exists(select from arm_deployment d where d.environment_id=e.id and d.status='waiting' and not ${pendingPeerReplan} and ${peerTargetMoved})`;
}
// A recovery worker can encounter a plan materialized before migration 022.
const writeRegion = sql<
  string | null
>`coalesce(w.region, w.target->>'location', s.arm_state->>'location',
  (select p->>'region' from version_translation v, lateral jsonb_array_elements(v.inventory->'subnets') p
   where w.kind='associateSubnet' and v.version=w.version and lower(p->>'id')=lower(w.resource_id) limit 1))`;
// The exact Azure differences that the Adopt of the write's Version takes.
const adoptedDifferences = sql<
  DriftDifference[] | null
>`(select jsonb_agg(a.difference)
  from drift_adoption a join version_commit c on c.set_id=a.set_id
  where c.number=w.version and a.environment_id=w.environment_id and lower(a.resource_id)=lower(w.resource_id)
    and ${adoptionKept(sql<number>`c.revision`)})`;

async function checkDeploymentStart(
  db: Db,
  tenant: string,
  env: string,
  guard: LeaseGuard,
  check: StartCheck,
) {
  // Reconcile old in-flight intents before checking the remaining pending plan.
  // Member steps of a membership Overwrite plan from the Deployed NSGs, so
  // stage 2 waits until they are done.
  const gate = await sql<{
    version: number;
  }>`select version from arm_deployment d
    where environment_id=${env} and status='running' and not prechecked
    and not exists(select from arm_resource_write w where (w.environment_id,w.version)=(d.environment_id,d.version)
      and w.status='inflight') and (precheck_due_at is null or precheck_due_at<=clock_timestamp())
    and not exists(select from arm_resource_write o where o.environment_id=d.environment_id and o.id like 'overwrite/%'
      and o.kind in ('createAsg','deleteAsg','updateNic') and o.status in ('pending','inflight')) order by version desc limit 1`.execute(
    db,
  );
  const job = gate.rows[0];
  if (!job) return;

  // Stage 2 compares regular plan writes with their Deployed State. An
  // Overwrite checks its confirmed drift and current ETag at dispatch.
  const closing = await closingWrites(db, tenant, env, job.version);
  // Where stage 2 failed single writes, the retry of one of them must still
  // see the Drift and the policies of the others.
  const { rows: checked } = await sql<
    Pick<
      ArmWrite,
      "id" | "resource_id" | "region" | "kind" | "target" | "adopted"
    > & {
      status: string;
      related: { resourceId: string; previous: ArmBaseline | null } | null;
      arm_state: ArmTarget | null;
      value: Parameters<typeof deployedBaseline>[1];
    }
  >`select w.id,w.status,w.resource_id,${writeRegion} region,w.kind,w.target,coalesce(w.member_baseline,s.arm_state) arm_state,${adoptedDifferences} adopted,
    case when w.kind not in ('createAsg','deleteAsg','updateNic') then s.value end as value,
    case when s.value ? 'importSource' then jsonb_build_object('resourceId',s.value->>'importSource','previous',
      (select n.value->'importBaseline' from deployed_state n where n.environment_id=w.environment_id and n.kind='nsg' and lower(n.resource_id)=lower(s.value->>'importSource')))
    when s.arm_state is null and s.value ? 'importBaseline' and w.target->>'kind'='nsg' then
      jsonb_build_object('resourceId',s.value#>>'{importBaseline,subnetIds,0}','previous',jsonb_build_object('kind','subnet','nsgId',s.resource_id))
    end related
      from arm_resource_write w left join deployed_state s on s.environment_id=w.environment_id and lower(s.resource_id)=lower(w.resource_id)
      where w.environment_id=${env} and w.version=${job.version}
        and (w.status='pending' or (${closing !== null} and w.status='failed' and w.precheck_denied)) and w.id not like 'overwrite/%' and w.kind<>${memberBarrier} and not exists(select from inventory_zone_flag f where f.environment_id=w.environment_id and lower(w.resource_id) in(lower(f.value->>'subnetId'),lower(f.value->>'managedNsgId')))
        -- The first member step checks the Deployed membership of a network interface.
        and not (w.id like 'nic2:%' and exists(select from arm_resource_write first where first.version=w.version and first.id='nic1:'||substr(w.id,6)))
        order by w.position`.execute(db);
  const writes = checked.filter((w) => w.status === "pending");
  let decision: Awaited<ReturnType<StartCheck>>;
  try {
    decision = writes.length
      ? await check(
          checked.map((w) => ({
            environmentId: env,
            resourceId: w.resource_id,
            region: w.region,
            kind: w.kind,
            target: w.target,
            previous: deployedBaseline(w.arm_state, w.value),
            ...(w.related && { related: w.related }),
            ...(w.adopted && { adoptedDrift: w.adopted }),
            ...(closing?.has(w.id) && { closesOnly: true as const }),
          })),
          { stage: "deployment", version: job.version, environmentId: env },
        )
      : null;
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
      await sql<DeploymentChange>`update arm_deployment set inventory_skipped=array(select id from arm_resource_write where environment_id=${env} and version=${job.version} and status='pending' and id not like 'overwrite/%' and kind<>${memberBarrier} and not(lower(resource_id)=any(${writes.map((w) => w.resource_id.toLowerCase())}::text[]))),precheck_due_at=null,prechecked=${failure === null},status=${failure === null ? "running" : "failed"},error=${failure}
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
  worker: ArmWorkerClock,
  recoveryOnly: boolean,
) {
  // A checkpoint must own the Environment lease in the same transaction as its write.
  const checkpoint = (statement: RawBuilder<unknown>) =>
    db.transaction().execute(async (trx) => {
      await guard(trx);
      return statement.execute(trx);
    });
  // Sample the database clock once per worker lifetime. A new worker takes
  // the full Settle time; ordinary lease/scheduler ticks keep the same floor.
  if (!worker.startedAt) {
    const clock = await db
      .selectNoFrom(sql<string>`clock_timestamp()::text`.as("at"))
      .executeTakeFirstOrThrow();
    worker.startedAt ??= clock.at;
  }
  await dispatchOverwrites(db, env, guard, recoveryOnly);
  if (!recoveryOnly) {
    await prepareDeployment(db, tenant, env, guard, worker.startedAt);
    await checkDeploymentStart(db, tenant, env, guard, check);
  }
  const reserve = regionalWriteBudget();

  const { rows } = await sql<
    ArmWrite & {
      engine_value: unknown;
      scopes: string[];
      previous_id: string | null;
      has_prior: boolean;
      prechecked: boolean;
      imported_subnet: boolean;
      imported_nsg: boolean;
      legacy_policy: PlanPolicy | null;
      retry_started: string | null;
    }
  >`select coalesce(r.differences,q.differences) as overwrite,coalesce(r.baseline,q.baseline) as "overwriteBaseline",
    q.id is not null and not exists(select from arm_resource_write later where later.environment_id=w.environment_id and later.version=w.version
      and later.position>w.position and lower(later.resource_id)=lower(w.resource_id) and (later.id='overwrite/'||q.id or later.id like 'overwrite/'||q.id||'/%')) as "overwriteFinal",q.actor as "overwriteActor",case when q.recovery_confirmed then q.actor end as "recoveryActor",w.id,w.version,w.resource_id,${writeRegion} region,w.kind,w.target,w.status,w.accepted,w.recovering,
    w.rechecked_for>w.version and d.status='running' and not exists(select from arm_deployment next where next.environment_id=w.environment_id and next.version>w.version) as "readOnlyProbe",d.prechecked,w.operation,w.attempts,w.engine_value,w.scopes,w.retry_started_at::text retry_started,coalesce(w.retry_started_at<=clock_timestamp()-interval '30 minutes',false) expired, d.status='superseded' or exists(select from arm_deployment n where n.environment_id=w.environment_id and n.version>w.version) as superseded,
    coalesce(s.kind='subnet' and s.value ? 'importSource', false) imported_subnet,
    coalesce(s.kind='nsg' and s.arm_state is null and s.value ? 'importBaseline' and w.target->>'kind'='nsg',false) imported_nsg,
    case when s.kind='nsg' and s.arm_state is null and not(s.value ? 'importBaseline') then s.value end as legacy_policy,s.resource_id as previous_id,s.resource_id is not null as has_prior,
    case when w.kind in ('createAsg','deleteAsg','updateNic') then w.member_baseline
      else coalesce(s.arm_state,s.value->'importBaseline',case when s.kind='subnet' then jsonb_build_object('kind','subnet','nsgId',s.value->'nsgId') end) end as previous,
    ${adoptedDifferences} adopted
    from arm_resource_write w join arm_deployment d using(environment_id,version)
    left join drift_overwrite q on (w.id='overwrite/'||q.id or w.id like 'overwrite/'||q.id||'/%') and q.environment_id=w.environment_id
    left join lateral(select m->'baseline' baseline,m->'differences' differences from jsonb_array_elements(coalesce(q.members,'[]'::jsonb)) m
      where lower(m->>'resourceId')=lower(w.resource_id) limit 1) r on true
    left join deployed_state s on s.environment_id=w.environment_id and lower(s.resource_id)=lower(w.resource_id)
    where w.environment_id=${env} and (w.status='inflight' or not exists(select from inventory_zone_flag f where f.environment_id=w.environment_id and lower(w.resource_id) in (lower(f.value->>'subnetId'),lower(f.value->>'managedNsgId')))) and (not ${recoveryOnly} or q.recovery_confirmed) and (w.status='inflight' or (w.status='pending' and ((d.status='running' and d.prechecked) or q.id is not null)))
    and (w.due_at<=clock_timestamp() or (w.status='inflight' and not w.accepted and exists(select from arm_deployment n where n.environment_id=w.environment_id and n.version>w.version))) order by version,position`.execute(
    db,
  );
  // The send permit reads the barriers again for its write.
  const held = await heldMemberBarriers(db, tenant, env);
  for (const step of rows) {
    // Dependencies may be completed by another Environment between two writes.
    if (
      step.status === "pending" &&
      (
        await armWriteWaits(
          db,
          tenant,
          env,
          step.version,
          [step.id],
          false,
          held,
        )
      ).length
    )
      continue;
    if (step.kind === memberBarrier) {
      await checkpoint(
        confirmMemberBarriers(tenant, env, step.version, [step.id]),
      );
      continue;
    }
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
    // A pending write held after its intent committed never left the process.
    let withdrawn = false;
    // Revalidate at intent reservation and after audit delivery, at wire dispatch.
    const sendBarrier = async (trx: Db) => {
      const recovery = await recoveryStatus(trx);
      if (
        !recovery.checkComplete ||
        recovery.identityDecisionRequired ||
        (recovery.mode === "recovery" && !step.recoveryActor)
      )
        return "busy" as const;
      if (
        step.recoveryActor &&
        (!recovery.since || step.recoveryActor.recoverySince !== recovery.since)
      )
        return "superseded" as const;
      if (step.overwrite) {
        await lockAccess(trx);
        if (
          !(await overwriteStillAllowed(
            trx,
            tenant,
            env,
            step.resource_id,
            step.overwriteActor ?? null,
          ))
        )
          return "outsideEnvironment" as const;
      }
      await publicationLock.execute(trx);
      await guard(trx);
      if (
        step.overwrite &&
        (
          await sql`select where managed_asg_overwrite_held(${env})
            or exists(select from drift_overwrite replacement where replacement.environment_id=${env} and 'overwrite/'||replacement.replaces=${step.id})`.execute(
            trx,
          )
        ).rows.length
      )
        return "superseded" as const;
      const newer =
        await sql`select from arm_deployment where environment_id=${env} and version>${step.version}
          union all select from recovery_handover h where h.environment_id=${env} and h.copied_through>=${step.version}
          and not exists(select from drift_overwrite q where q.environment_id=h.environment_id
            and (${step.id}='overwrite/'||q.id or ${step.id} like 'overwrite/'||q.id||'/%') and q.requested_at>=h.confirmed_at) limit 1`.execute(
          trx,
        );
      if (newer.rows.length) return "superseded" as const;
      const stale =
        await sql`select from arm_deployment d where d.environment_id=${env} and d.version=${step.version}
        and (d.plan_version is null or exists(select from version_commit c join change_set s on s.id=c.set_id where s.tenant_id=${tenant}
        and c.number>d.plan_version))`.execute(trx);
      if (step.readOnlyProbe) return "busy" as const;
      if (!step.overwrite && stale.rows.length)
        return "precheckRequired" as const;
      if (
        (
          await sql`select from inventory_zone_flag where environment_id=${env} and ${step.resource_id.toLowerCase()} in (lower(value->>'subnetId'),lower(value->>'managedNsgId'))`.execute(
            trx,
          )
        ).rows.length
      )
        return "busy" as const;
      if (
        !step.overwrite &&
        (
          await sql`update arm_deployment set prechecked=false where environment_id=${env} and version=${step.version} and ${step.id}=any(inventory_skipped) returning version`.execute(
            trx,
          )
        ).rows.length
      )
        return "precheckRequired" as const;
      const membership =
        await sql`select from environment_member m join environment e on m.environment_id=e.id where e.id=${env} and e.tenant_id=${tenant}
          and e.inventory='verified' and m.resource=${step.resource_id.split("/").slice(0, 3).join("/").toLowerCase()}`.execute(
          trx,
        );
      if (!membership.rows.length) return "outsideEnvironment" as const;
      // Reconciliation may GET an inflight write at any time. Resending it
      // against the old baseline still requires a fresh send permit.
      if (
        (await armWriteWaits(trx, tenant, env, step.version, [step.id])).length
      )
        return "busy" as const;
      if (step.imported_nsg || step.imported_subnet) {
        const fresh =
          await sql`select from network_observation where environment_id=${env}
          and complete and observed_at::text=${step.observationStamp ?? null}
          and next_read_at>clock_timestamp() and observed_at>clock_timestamp()-interval '24 hours'`.execute(
            trx,
          );
        if (!fresh.rows.length) return "inventoryChanged" as const;
      }
    };
    const start = async (region = step.region) => {
      const permit = await auditTransaction(db, async (trx, record) => {
        const held = await sendBarrier(trx);
        if (held) return held;
        if (!step.prechecked && !step.overwrite)
          return "precheckRequired" as const;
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
        await sql`update arm_resource_write set region=${region},status='inflight',recovering=false,retry_started_at=case when recovering then clock_timestamp() else coalesce(retry_started_at,clock_timestamp()) end,accepted=false,operation=null,succeeded_at=null where ${where}`.execute(
          trx,
        );
        await auditDeployment(trx, record, tenant, [event("sending")]);
        return "ready" as const;
      });
      // Audit delivery may have blocked after the intent committed. Check
      // ownership again immediately before returning the network permit.
      if (permit === "ready") {
        step.dispatchDeadline = performance.now() + armWriteTimeoutMs;
        const barrier = await db.transaction().execute(sendBarrier);
        if (barrier) {
          withdrawn = step.status === "pending";
          return barrier;
        }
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
    let adoptionSubnet: string | undefined;
    if (step.imported_nsg && step.target?.kind === "nsg") {
      const {
        rows: [zone],
      } = await sql<{
        subnet: string;
      }>`select value->>'subnetId' subnet from rule_base_value
        where kind='zone' and id=${step.target.tags["nsgfw-zone"]} and first_version<=${step.version}
        and (end_version is null or end_version>${step.version}) and value->>'environmentId'=${env}
        and lower(value->>'managedNsgId')=lower(${step.resource_id})`.execute(
        db,
      );
      if (
        zone &&
        step.previous?.kind === "adoptedNsg" &&
        step.previous.nicIds?.length === 0 &&
        step.previous.subnetIds?.length === 1 &&
        step.previous.subnetIds[0]?.toLowerCase() === zone.subnet.toLowerCase()
      )
        adoptionSubnet = zone.subnet;
    }
    if (
      step.imported_subnet &&
      step.previous?.kind === "subnet" &&
      step.previous.nsgId
    ) {
      const sourceId = step.previous.nsgId;
      const { rows } = await sql<{
        baseline: ArmBaseline;
      }>`select value->'importBaseline' baseline from deployed_state where environment_id=${env} and kind='nsg' and lower(resource_id)=lower(${sourceId})`.execute(
        db,
      );
      step.sourcePolicy = { id: sourceId, baseline: rows[0]?.baseline ?? null };
    }
    if (
      adoptionSubnet ||
      (step.target?.kind === "subnet" &&
        step.previous?.kind === "subnet" &&
        (step.previous.nsgId === null || step.imported_subnet))
    ) {
      const { inventory } = await db
        .selectFrom("version_translation")
        .select("inventory")
        .where("version", "=", step.version)
        .executeTakeFirstOrThrow();
      const facts = await db
        .selectFrom("network_observation")
        .select(["snapshot", sql<string>`observed_at::text`.as("stamp")])
        .where("environment_id", "=", env)
        .where("complete", "=", true)
        .where(
          "observed_at",
          ">",
          sql<Date>`clock_timestamp()-interval '24 hours'`,
        )
        .where("next_read_at", ">", sql<Date>`clock_timestamp()`)
        .executeTakeFirst();
      const id = (adoptionSubnet ?? step.resource_id).toLowerCase();
      const pin = inventory.subnets?.find((s) => s.id.toLowerCase() === id);
      const observed = facts?.snapshot?.subnets.find(
        (s) => s.id.toLowerCase() === id,
      );
      if (facts) step.observationStamp = facts.stamp;
      const recoveryOwner =
        step.previous?.kind === "adoptedNsg"
          ? step.previous.recoveryMarkers?.["nsgfw-managed-by"]
          : undefined;
      const source =
        adoptionSubnet &&
        (recoveryOwner
          ? facts?.snapshot?.managedNsgs?.find(
              (n) =>
                n.owner === recoveryOwner &&
                n.snapshot.id.toLowerCase() === step.resource_id.toLowerCase(),
            )?.snapshot
          : facts?.snapshot?.nsgs?.find(
              (n) => n.id.toLowerCase() === step.resource_id.toLowerCase(),
            ));
      step.onboarding = {
        subnetId: adoptionSubnet ?? step.resource_id,
        nsgId: adoptionSubnet
          ? step.resource_id
          : step.previous?.kind === "subnet"
            ? step.previous.nsgId
            : null,
        ...(pin && { pin }),
        ...(source && { source }),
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
      (step.imported_nsg && !adoptionSubnet) ||
      (step.has_prior && !step.previous)
        ? ({ status: "failed", reason: "Unverified NSG baseline." } as const)
        : await execute(step, start, async () => {
            await checkpoint(sql`update arm_resource_write set accepted=true,succeeded_at=clock_timestamp()
              where ${where} and status='inflight' and succeeded_at is null`);
          });
    await auditTransaction(db, async (trx, record) => {
      await publicationLock.execute(trx);
      await guard(trx);
      if (attempt)
        await attempt.close(
          trx,
          outcome.status === "retry" ? (outcome.cooldownMs ?? 0) : 0,
        );
      // Undo the intent of a write the dispatch barrier held: it waits again
      // like a pending write instead of counting as a write in flight.
      if (withdrawn)
        await sql`update arm_resource_write set status='pending',retry_started_at=${step.retry_started}::timestamptz
          where ${where}`.execute(trx);
      if (outcome.status === "retry") {
        if (outcome.recheck) {
          // Readback resolved the old intent against its baseline. Admit a fresh
          // attempt only after Stage 2 has checked this pending target as well.
          await sql`update arm_resource_write set status='pending',accepted=false,operation=null,recovering=false,succeeded_at=null,
            retry_started_at=null,due_at=clock_timestamp(),error=null where ${where}`.execute(
            trx,
          );
          return;
        }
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
        (step.status === "inflight" || (!!attempt && !withdrawn)) &&
        !outcome.resolved
          ? "uncertain"
          : outcome.status === "retry"
            ? "failed"
            : outcome.status;
      const reason =
        outcome.status === "retry"
          ? step.readOnlyProbe
            ? "Previous ARM operation remains unresolved: " + step.resource_id
            : ("ARM retry timed out. " + (outcome.reason ?? "")).trim()
          : outcome.reason;
      if (outcome.status === "confirmed") {
        const kind = step.kind === "associateSubnet" ? "subnet" : "nsg";
        const member =
          step.kind === "updateNic"
            ? "nic"
            : step.kind === "createAsg" || step.kind === "deleteAsg"
              ? "asg"
              : null;
        if (step.overwrite && !member)
          await sql`delete from resource_drift where environment_id=${env} and resource_id=${step.resource_id} and baseline=${JSON.stringify(step.target)}::jsonb and differences=${JSON.stringify(step.overwrite)}::jsonb`.execute(
            trx,
          );
        // The last member step restores the reviewed Deployed membership.
        // The Deployed row keeps its value; its confirmation starts peer Settle.
        if (member && step.overwrite) {
          if (step.overwriteFinal) {
            await sql`delete from resource_drift where environment_id=${env} and kind=${member} and resource_id=${step.resource_id.toLowerCase()}
              and baseline=${JSON.stringify(step.overwriteBaseline)}::jsonb`.execute(
              trx,
            );
            await sql`update deployed_member set confirmed_at=clock_timestamp() where environment_id=${env} and kind=${member}
              and lower(resource_id)=lower(${step.resource_id})`.execute(trx);
          }
        }
        // A network interface that left every Managed ASG keeps its row. A
        // wait in another Environment confirms the empty membership by it.
        else if (member && step.target)
          await sql`insert into deployed_member(environment_id,kind,resource_id,value,arm_state,confirmed_at)
            values(${env},${member},${step.resource_id},${JSON.stringify(step.engine_value)}::jsonb,${JSON.stringify(step.target)}::jsonb,clock_timestamp())
            on conflict(environment_id,kind,resource_id) do update set value=excluded.value,arm_state=excluded.arm_state,confirmed_at=excluded.confirmed_at`.execute(
            trx,
          );
        else if (member)
          await sql`delete from deployed_member where environment_id=${env} and kind=${member} and lower(resource_id)=lower(${step.resource_id})`.execute(
            trx,
          );
        else if (!step.overwrite && step.target)
          await sql`insert into deployed_state(environment_id,kind,resource_id,value,arm_state,confirmed_at)
          values(${env},${kind},${step.previous_id ?? step.resource_id},${JSON.stringify(step.engine_value)}::jsonb,${JSON.stringify(outcome.observed ?? step.target)}::jsonb,clock_timestamp())
          on conflict(environment_id,kind,resource_id) do update set value=excluded.value,arm_state=excluded.arm_state,confirmed_at=excluded.confirmed_at`.execute(
            trx,
          );
        else if (step.overwrite && step.target)
          await sql`update deployed_state s set confirmed_at=clock_timestamp() where environment_id=${env} and kind=${kind}
            and lower(resource_id)=lower(${step.resource_id}) and value=${JSON.stringify(step.engine_value)}::jsonb
            and ${deployedArmCheckpoint}=${JSON.stringify(step.target)}::jsonb`.execute(
            trx,
          );
        else if (!step.overwrite)
          await sql`delete from deployed_state where environment_id=${env} and kind=${kind} and lower(resource_id)=lower(${step.resource_id})`.execute(
            trx,
          );
      }
      if (
        outcome.status === "confirmed" &&
        step.imported_subnet &&
        step.previous?.kind === "subnet" &&
        step.previous.nsgId
      ) {
        await sql`update deployed_state d set value=jsonb_set(value,'{importBaseline,subnetIds}', (
          select coalesce(jsonb_agg(id),'[]'::jsonb) from jsonb_array_elements_text(value#>'{importBaseline,subnetIds}') id where lower(id)<>lower(${step.resource_id})))
          where environment_id=${env} and kind='nsg' and lower(resource_id)=lower(${step.previous.nsgId}) and value ? 'importBaseline'`.execute(
          trx,
        );
        // After the last swap the legacy NSG is outside management again. A later
        // onboarding must seed its policy and associations from a fresh snapshot.
        await sql`delete from deployed_state d where d.environment_id=${env} and d.kind='nsg'
          and lower(d.resource_id)=lower(${step.previous.nsgId}) and d.value->>'managed'='false'
          and not exists(select from deployed_state s where s.environment_id=d.environment_id and s.kind='subnet'
            and lower(s.value->>'nsgId')=lower(d.resource_id))`.execute(trx);
      }
      await sql`update arm_resource_write set status=${status},confirmed_at=case when ${status}='confirmed' then statement_timestamp() end,
        succeeded_at=case when ${status}='confirmed' then coalesce(succeeded_at,statement_timestamp()) else succeeded_at end,
        error=${reason ?? null} where ${where}`.execute(trx);
      await auditDeployment(trx, record, tenant, [event(status, reason)]);
    });
  }
  if (recoveryOnly) return;
  const { rows: ready } = await endedDeploymentsQuery(tenant, env).execute(db);
  for (const job of ready) {
    let result: WriteResult = job.failure
      ? { status: "failed", reason: job.failure }
      : { status: "confirmed" };
    if (!job.failure) {
      // Check the entire Environment in one pass. A retry repeats every GET.
      // A flagged Zone waits for a person, so its missing subnet is no failure
      // of this Deployment (ADR 0029).
      const { rows: targets } = await sql<{
        resource_id: string;
        checkpoint: DeployedArmCheckpoint | null;
      }>`
        select s.resource_id,${deployedArmCheckpoint} as checkpoint from deployed_state s
        where s.environment_id=${env} and ${managedDeployedResource}
          and not exists(select from inventory_zone_flag f where f.environment_id=s.environment_id and lower(s.resource_id) in (lower(f.value->>'subnetId'),lower(f.value->>'managedNsgId')))
        union all select resource_id,arm_state from deployed_member m where environment_id=${env} and value->'asgs' is distinct from '[]'::jsonb
          and not ${scaleSetNicRow(sql`resource_id`)} and ${readableMember("m")}
        union all select resource_id,null from arm_resource_write where environment_id=${env} and version=${job.version} and target is null and status='confirmed' and kind<>${memberBarrier}`.execute(
        db,
      );
      for (const item of targets) {
        result = await verify(item.resource_id, armBaseline(item.checkpoint));
        // A Retired NSG can outlive its subnet (ADR 0029). Azure must still
        // show no subnet: one created again under this ID is Drift.
        if (
          result.status === "failed" &&
          (await retiredSubnetDeleted(db, env, item.resource_id))
        )
          result = await verify(item.resource_id, null);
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
  await auditTransaction(db, async (trx, record) => {
    await publicationLock.execute(trx);
    await guard(trx);
    const parked =
      await sql<DeploymentChange>`update arm_deployment d set status='waiting'
      where environment_id=${env} and status='running' and prechecked and ${onlyPeerWork(tenant)}
      returning environment_id,version,status`.execute(trx);
    await auditDeployment(trx, record, tenant, parked.rows);
  });
  await checkpoint(sql`update arm_deployment set settle_sweep_active=false
    where environment_id=${env} and settle_sweep_active`);
}
/** The running Deployments of the Environment whose writes have ended, with
 * the first failure. A failure ends the local Deployment after independent
 * work has finished. Descendants stay pending; a retry of their predecessor
 * can release them. */
export function endedDeploymentsQuery(tenant: string, env: string) {
  return sql<{
    version: number;
    failure: string | null;
    expired: boolean;
  }>`select version,
    (select coalesce(w.error,'ARM write failed.') from arm_resource_write w where (w.environment_id,w.version)=(d.environment_id,d.version)
      and w.status in ('failed','uncertain') order by w.position limit 1) failure,
    verify_started_at < clock_timestamp()-interval '30 minutes' expired from arm_deployment d
    where environment_id=${env} and status='running' and ${hasDeploymentPlan} and prechecked and coalesce(verify_due_at,now())<=clock_timestamp()
    and (not exists(select from arm_resource_write w where (w.environment_id,w.version)=(d.environment_id,d.version)
      and w.status in ('pending','inflight')) or ${failureEndsWork(tenant)})`;
}
export async function runArmDeployment(
  db: Db,
  tenant: string,
  env: string,
  execute: Execute,
  verify: Verify,
  check: StartCheck,
  leaseMs?: number,
  worker: ArmWorkerClock = processClock,
  recoveryOnly = false,
) {
  return withDeploymentLease(
    db,
    tenant,
    env,
    (conn, guard) =>
      runWrites(
        conn,
        tenant,
        env,
        execute,
        verify,
        guard,
        check,
        worker,
        recoveryOnly,
      ),
    leaseMs,
  );
}
