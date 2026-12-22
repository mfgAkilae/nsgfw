import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { sql, type Kysely } from "kysely";
import {
  armSecurityRules,
  closesOnlyNsgWrites,
  closingNsgWrites,
  planWrites,
  pinnedAsgMembers,
  remainingSettleDependencies,
  type WriteBarrier,
  type WriteEdge,
  type RecentWrite,
  WriteOrderError,
  versionWriteState,
  type WriteState,
  type WriteFacts,
  type TranslationSnapshot,
  MemberStepError,
  memberStepFailure,
  memberStepStates,
} from "@nsgfw/engine";
import type { NetworkObservation } from "@nsgfw/model/inventory";
import type { ArmTarget } from "@nsgfw/model/environments";
import type { Database } from "./index.js";
import { auditDeployment, type DeploymentChange } from "./deployment-audit.js";
import {
  armWriteWaits,
  confirmMemberBarriers,
  memberBarrier,
  passedBarrierWaits,
  recordLegacySettle,
  onlyPeerWork,
  peerTargetMoved,
  pendingPeerReplan,
} from "./arm-write-waits.js";
import { auditTransaction, zoneScopes } from "./audit-log.js";
import { retiredZones } from "./retired-zones.js";
import { ruleBaseIntervals, versionEntities } from "./version-values.js";
import { recordDeletedMembers } from "./member-adopt.js";
import {
  managedAsgWriteDependencies,
  memberStepsRequired,
  pendingManagedAsgMembers,
} from "./deployment-managed-asg.js";
import {
  currentPins,
  deployedMembership,
  memberWrite,
  memberWriteKinds,
  seedAdoptedAsgs,
  subscriptionOwners,
} from "./deployment-members.js";

import type { LeaseGuard } from "./deployment-lease.js";
import { scaleSetNicRow } from "./scale-set.js";

export const publicationLock = sql`select pg_advisory_xact_lock(1314080582,69)`;
// Modern plans record even an empty plan. Before that marker existed, only
// ordinary resource writes prove the worker actually materialized a plan.
export const hasDeploymentPlan = sql`(d.write_order_recorded or exists(select from arm_resource_write planned
  where (planned.environment_id,planned.version)=(d.environment_id,d.version) and planned.id not like 'overwrite/%'))`;
/** Issue 230: a barrier is a row of the Environment of the writes after it.
 * NSG and subnet writes after one barrier can belong to several; each gets a
 * row named by the barrier and its Environment, also when there is one: the
 * barrier's name leaves their Environment out, and a Version holds a row
 * name in one Environment only. */
export function barrierRows(
  barrier: Pick<WriteBarrier, "id" | "after">,
  owner: (write: string) => string | undefined,
) {
  const byOwner = new Map<string, string[]>();
  for (const after of barrier.after) {
    const env = owner(after);
    if (!env) throw new Error("Member-step barrier without Environment.");
    byOwner.set(env, [...(byOwner.get(env) ?? []), after]);
  }
  const nsgs = barrier.after.some((id) => /^(nsg|subnet):/.test(id));
  return [...byOwner].map(([env, after]) => ({
    id:
      byOwner.size === 1 && !nsgs
        ? barrier.id
        : "barrier:" +
          createHash("sha256")
            .update(JSON.stringify([barrier.id, env]))
            .digest("hex")
            .slice(0, 32),
    owner: env,
    after,
  }));
}
export function plannedArmTarget(
  value:
    | TranslationSnapshot["nsgs"][number]
    | WriteState["subnets"][number]
    | undefined,
  region: string | null,
  instanceId: string,
  version: number,
  flushConnection: boolean,
): ArmTarget | null {
  if (!value) return null;
  if ("subnetId" in value) return { kind: "subnet", nsgId: value.nsgId };
  return {
    kind: "nsg",
    rules: armSecurityRules(value),
    location: region,
    tags: {
      "nsgfw-managed-by": instanceId,
      "nsgfw-zone": value.zoneId,
      "nsgfw-version": String(version),
    },
    flushConnection,
  };
}

async function deploymentInputs(
  trx: Kysely<Database>,
  tenant: string,
  planVersion: number,
) {
  const stored = await trx
    .selectFrom("version_translation")
    .select(["inventory", "nsgs"])
    .where("version", "=", planVersion)
    .executeTakeFirstOrThrow();
  const catalog = await trx
    .selectFrom("environment")
    .select(["id", "flush_connection", "deployment_mode"])
    .where("tenant_id", "=", tenant)
    .execute();
  const envs = new Map(catalog.map((e) => [e.id, e.flush_connection]));
  // Both Deployment modes run member steps: ARM writes them, Terraform puts
  // each step into its own pull request (ADR 0010, ADR 0024).
  const stepping = new Set(catalog.map((e) => e.id));
  const terraform = new Set(
    catalog.flatMap((e) => (e.deployment_mode === "Terraform" ? [e.id] : [])),
  );
  const zones = (
    await versionEntities(trx, planVersion).where("kind", "=", "zone").execute()
  ).flatMap((z) =>
    z.kind === "zone" && envs.has(z.value.environmentId) ? [z.value] : [],
  );
  // Retirement removes the active Zone, while its NSG and subnet remain managed.
  // Resolve the historical association inside this tenant before planning from it.
  const history = stored.nsgs.some((n) => n.retiredSubnet)
    ? await retiredZones(trx, tenant, planVersion)
    : [];
  const managed = [...history, ...zones];
  const byNsg = new Map(managed.map((z) => [z.managedNsgId.toLowerCase(), z]));
  const bySubnet = new Map(managed.map((z) => [z.subnetId.toLowerCase(), z]));
  const nsgs = stored.nsgs.filter((n) =>
    byNsg.has(n.managedNsgId.toLowerCase()),
  );
  const resources = await trx
    .selectFrom("deployed_state")
    .selectAll()
    .where("environment_id", "in", [...envs.keys()])
    .execute();
  const { rows: observed } = await sql<{
    vnets: NetworkObservation["vnets"];
  }>`select o.snapshot->'vnets' vnets from network_observation o join environment e on e.id=o.environment_id where o.complete and e.tenant_id=${tenant}`.execute(
    trx,
  );
  const pins = (
    await versionEntities(trx, planVersion, await ruleBaseIntervals(trx))
      .where("kind", "=", "address")
      .where(sql<boolean>`value->>'kind'='managedAsg'`)
      .execute()
  ).flatMap((v) => (v.kind === "address" ? [v.value] : []));
  const membership = await deployedMembership(trx, tenant);
  const { addresses, released } = currentPins(
    pins,
    zones,
    pins.length || membership.asgs.length
      ? await subscriptionOwners(trx, tenant)
      : [],
    membership.asgs,
  );
  const asgMembers = pinnedAsgMembers(stored.inventory, addresses);
  const adopted = new Map(
    membership.adopted.map((a) => [a.value.id.toLowerCase(), a.baseline]),
  );
  // memberStepStates leaves adopted ASGs the target still uses out of the
  // Deployed ones, so their createAsg writes the marker (#205).
  const { deployed: confirmedMembers, target: desiredMembers } =
    memberStepStates(
      membership,
      addresses,
      stored.inventory,
      stepping,
      asgMembers,
      released,
    );
  // Only membership that member steps cannot write still holds writes.
  const stepped = new Set(
    [...confirmedMembers.asgs, ...desiredMembers.asgs].map((a) =>
      a.id.toLowerCase(),
    ),
  );
  const members = (
    await pendingManagedAsgMembers(trx, tenant, addresses)
  ).filter(
    (m) =>
      !released.has(m.asg) && (!stepping.has(m.owner) || !stepped.has(m.asg)),
  );
  const target: WriteState = {
    ...versionWriteState({
      base: { zones },
      inventory: stored.inventory,
      nsgs,
    }),
    asgs: desiredMembers.asgs,
    members: desiredMembers.members,
  };
  const deployed: WriteState = {
    nsgs: resources.flatMap((r) =>
      "managedNsgId" in r.value ? [r.value] : [],
    ),
    subnets: resources.flatMap((r) => ("subnetId" in r.value ? [r.value] : [])),
    asgs: confirmedMembers.asgs,
    members: confirmedMembers.members,
  };
  for (const member of members)
    if (!asgMembers.has(member.asg)) asgMembers.set(member.asg, []);
  const facts = {
    pinnedVnets: stored.inventory.vnets ?? [],
    externalAsgs: stored.inventory.externalAsgs ?? [],
    asgMembers,
    observedVnets: observed.flatMap((o) => o.vnets),
  };
  return {
    stored,
    nsgs,
    envs,
    terraform,
    byNsg,
    bySubnet,
    target,
    resources,
    deployed,
    confirmedMembers,
    desiredMembers,
    adopted,
    members,
    facts,
  };
}

/** The Deployed state and planning facts of a Version, for a membership
 * Overwrite that plans member steps from Azure back to the Deployed state. */
export async function deployedPlanInputs(
  trx: Kysely<Database>,
  tenant: string,
  planVersion: number,
): Promise<{ deployed: WriteState; facts: WriteFacts }> {
  const { deployed, facts } = await deploymentInputs(trx, tenant, planVersion);
  return { deployed, facts };
}

// Called under the publication lock. An open older Terraform PR may still be
// merged, so only inspect the successor here. The stage lifecycle owns closing
// the older PR and observation can change the baseline before the next sweep.
export async function terraformPlanClosesOnly(
  trx: Kysely<Database>,
  tenant: string,
  env: string,
  version: number,
  planVersion: number | null,
) {
  const {
    rows: [head],
  } = await sql<{ version: number }>`select max(c.number) as version
    from version_commit c join change_set s on s.id=c.set_id where s.tenant_id=${tenant}`.execute(
    trx,
  );
  if (!head) return false;
  const latest = planVersion ?? head.version;
  try {
    const { byNsg, bySubnet, target, resources, deployed, facts } =
      await deploymentInputs(trx, tenant, latest);
    if (planVersion !== null) {
      const { rows } = await sql<{
        resourceId: string;
        kind: string;
        value: WriteState["nsgs"][number] | null;
      }>`
        select resource_id as "resourceId",kind,engine_value as value from arm_resource_write
        where environment_id=${env} and version=${version}
        and status not in ('confirmed','superseded') and kind<>${memberBarrier}`.execute(
        trx,
      );
      return closesOnlyNsgWrites(
        deployed,
        rows.map((row) => ({ ...row, policy: row.value })),
        facts,
      );
    }
    const owners = new Map(
      resources.map((row) => [
        row.resource_id.toLowerCase(),
        row.environment_id,
      ]),
    );
    const desired = new Map(
      target.nsgs.map((nsg) => [nsg.managedNsgId.toLowerCase(), nsg]),
    );
    const writes = planWrites(deployed, target, facts).writes.filter(
      (write) => {
        const id = write.resourceId.toLowerCase();
        return (
          ((write.kind === "associateSubnet" ? bySubnet : byNsg).get(id)
            ?.environmentId ?? owners.get(id)) === env
        );
      },
    );
    return closesOnlyNsgWrites(
      deployed,
      writes.map((write) => ({
        ...write,
        policy: desired.get(write.resourceId.toLowerCase()) ?? null,
      })),
      facts,
    );
  } catch {
    // Missing or ambiguous policy inputs cannot earn a batching exemption.
    return false;
  }
}

/** The unfinished writes of a closing Commit of the tool that stage 2 treats
 * on their own (ADR 0022), or null for any other Commit. The mark of the
 * Commit describes only its own change, while the plan also carries what
 * earlier Deployments did not deliver. So no Commit without the mark since
 * the last complete Deployment may have changed a resource that this one
 * writes, or the write itself must prove that it only closes traffic. */
export async function closingWrites(
  db: Kysely<Database>,
  tenant: string,
  env: string,
  version: number,
): Promise<ReadonlySet<string> | null> {
  const {
    rows: [plan],
  } = await sql<{ version: number; marked: boolean }>`
    select greatest(d.version,d.plan_version) version,
      (select terraform_close_only from version_commit where number=d.version) marked
    from arm_deployment d where d.environment_id=${env} and d.version=${version}`.execute(
    db,
  );
  if (!plan?.marked) return null;
  const { rows } = await sql<{
    id: string;
    resourceId: string;
    kind: string;
    policy: WriteState["nsgs"][number] | null;
  }>`select id,resource_id as "resourceId",kind,engine_value as policy from arm_resource_write
    where environment_id=${env} and version=${version} and status in ('pending','failed')
      and id not like 'overwrite/%' and kind<>${memberBarrier}`.execute(db);
  if (!(await carriesUnmarked(db, tenant, env, version, plan.version)))
    return new Set(rows.map((write) => write.id));
  try {
    const { deployed, facts } = await deployedPlanInputs(
      db,
      tenant,
      plan.version,
    );
    return new Set(
      Array.from(closingNsgWrites(deployed, rows, facts), ({ id }) => id),
    );
  } catch {
    // Missing or ambiguous policy inputs cannot earn the exemption.
    return new Set();
  }
}

/** Whether a Commit without the mark can have left something undelivered that
 * this Deployment writes. A re-home brings what the Environment before did
 * not deliver, and member steps follow the Zones of their VNet, so a changed
 * Zone also counts for its NSG and for every member write. */
async function carriesUnmarked(
  db: Kysely<Database>,
  tenant: string,
  env: string,
  version: number,
  planVersion: number,
) {
  const { rows: commits } = await sql<{ number: number }>`
    select c.number from version_commit c join change_set s on s.id=c.set_id
    where s.tenant_id=${tenant} and not c.terraform_close_only and c.number<=${planVersion}
      and c.number>coalesce((select max(done.version) from arm_deployment done
        where done.environment_id=${env} and done.version<${version} and done.status='deployed'),0)`.execute(
    db,
  );
  if (!commits.length) return false;
  const numbers = sql`any(${commits.map((c) => c.number)}::int[])`;
  const intervals = await ruleBaseIntervals(db);
  const { rows } = await sql`
    with written as materialized (
      select lower(resource_id) id,kind=any(${memberWriteKinds}::text[]) member from arm_resource_write
      where environment_id=${env} and version=${version} and id not like 'overwrite/%' and kind<>${memberBarrier}
    ), entity as materialized (
      select v.kind,v.value from ${intervals} v
      where v.kind in ('zone','address') and (v.first_version=${numbers} or v.end_version=${numbers})
    ), changed as (
      select lower(coalesce(f.value->>'nsg',f.value->>'managedNsgId')) id from version_fact f
      where f.kind in ('nsg','nsgRule') and (f.first_version=${numbers} or f.end_version=${numbers})
      union all select lower(id) from entity z,lateral (values(z.value->>'subnetId'),(z.value->>'managedNsgId')) r(id) where z.kind='zone'
      union all select lower(id) from entity a,lateral jsonb_array_elements(a.value->'workloads') w,
        lateral (values(w->>'id'),(w->>'managedAsgId')) r(id) where a.value->>'kind'='managedAsg'
    )
    -- As a join, PostgreSQL compares every write with every changed Rule.
    select where exists(select id from written intersect select id from changed)
      or exists(select from entity z where z.kind='zone' and z.value->>'environmentId'=${env}
        and exists(select from written where member))`.execute(db);
  return rows.length > 0;
}

// A member write that an earlier release planned for a scale-set interface.
const unsentScaleSetWrite = sql<boolean>`(kind='updateNic' and status in ('pending','failed')
  and id not like 'overwrite/%' and ${scaleSetNicRow(sql`resource_id`)})`;

export async function prepareDeployment(
  db: Kysely<Database>,
  tenant: string,
  env: string,
  guard: LeaseGuard,
  workerStartedAt: string,
) {
  return auditTransaction(db, async (trx, record) => {
    await publicationLock.execute(trx);
    await guard(trx);
    const {
      rows: [job],
    } = await sql<{
      version: number;
      status: string;
      write_order_recorded: boolean;
      has_plan: boolean;
      latest: number;
      held: boolean;
      plan_version: number | null;
      member_steps_planned: boolean;
      member_writes_held: boolean;
      adopted_asg_gone: boolean;
      scale_set_planned: boolean;
      created_nsg_known: boolean;
      peer_target_moved: boolean;
      error: string | null;
    }>`select version,status,write_order_recorded,plan_version,member_steps_planned,error,
        ${peerTargetMoved} as peer_target_moved,
        exists(select from arm_resource_write w where w.environment_id=d.environment_id and w.version=d.version
          and w.status='failed' and w.error=${memberStepsRequired}) as member_writes_held,
        exists(select from arm_resource_write w where w.environment_id=d.environment_id and w.version=d.version
          and w.kind='createAsg' and w.status in ('pending','failed') and w.member_baseline->>'kind'='asg'
          and jsonb_typeof(w.member_baseline->'tags'->'nsgfw-managed-by') is distinct from 'string'
          and not exists(select from deployed_member m where m.environment_id=w.environment_id and m.kind='asg'
            and lower(m.resource_id)=lower(w.resource_id))) as adopted_asg_gone,
        exists(select from arm_resource_write where environment_id=d.environment_id and version=d.version
          and ${unsentScaleSetWrite}) as scale_set_planned,
        exists(select from arm_resource_write w join deployed_state s on s.environment_id=w.environment_id and s.kind='nsg'
          and lower(s.resource_id)=lower(w.resource_id) where w.environment_id=d.environment_id and w.version=d.version
          and w.kind='createNsg' and w.status in ('pending','failed') and s.arm_state is not null
          and s.value is distinct from w.engine_value) as created_nsg_known,
        ${hasDeploymentPlan} as has_plan,
        ${pendingPeerReplan} as held,(select max(c.number) from version_commit c join change_set s on s.id=c.set_id where s.tenant_id=${tenant}) latest from arm_deployment d where environment_id=${env} order by version desc limit 1`.execute(
      trx,
    );
    if (!job || job.held) return;
    if (
      job.status === "waiting" ||
      (job.status === "running" && !job.has_plan)
    ) {
      const resumed =
        await sql<DeploymentChange>`update arm_deployment d set status=${job.has_plan ? "running" : "queued"},
          replan_hold=null,settle_from=clock_timestamp()
        where environment_id=${env} and version=${job.version} and (d.status='running' or replan_hold is not null or not ${onlyPeerWork(tenant)})
        returning environment_id,version,status`.execute(trx);
      if (resumed.rows[0]) job.status = resumed.rows[0].status;
      await auditDeployment(trx, record, tenant, resumed.rows);
    }
    // Establish the recovery floor while the previous Version still owns its
    // pending writes. A successor planned in this transaction inherits it.
    await sql`update arm_deployment set settle_sweep_active=true,
      settle_from=greatest(settle_from,${workerStartedAt}::timestamptz,
        case when settle_sweep_active then clock_timestamp() end)
      where environment_id=${env} and status='running'`.execute(trx);
    if (!job.write_order_recorded && ["running", "failed"].includes(job.status))
      await recordLegacySettle(trx, env, job.version);
    const requests = await sql<{
      version: number;
      write_ids: string[];
    }>`delete from arm_deployment_retry where environment_id=${env} returning version,write_ids`.execute(
      trx,
    );
    const retry = requests.rows.find((r) => r.version === job.version);
    // Resuming the initial peer wait can queue the plan while an independent
    // Overwrite already has an accepted retry on this Version.
    if (
      retry &&
      ["queued", "running", "waiting", "failed"].includes(job.status)
    ) {
      // A blocked descendant has never been sent. Release it back to the
      // dependency check when its prerequisite is retried. Other failures stay put.
      await sql`with recursive resumed(id) as (
        select unnest(${retry.write_ids}::text[])
        union select w.id from arm_resource_write w join resumed r
        on exists(select from jsonb_to_recordset(w.dependencies) dep(id text,version int)
          where dep.id=r.id and coalesce(dep.version,w.version)=w.version)
        where w.environment_id=${env} and w.version=${job.version} and w.status='failed' and w.error='Dependency failed.'
      ) update arm_resource_write set status=case when status='uncertain' then 'inflight' else 'pending' end,
        recovering=status='uncertain', accepted=status='uncertain' and accepted,
        operation=case when status='uncertain' then operation end, rechecked_for=null,retry_started_at=null,due_at=clock_timestamp(),error=null
        where environment_id=${env} and version=${job.version} and status in ('failed','uncertain') and id in(select id from resumed)`.execute(
        trx,
      );
      job.status = job.has_plan ? "running" : "queued";
      if (job.status === "queued")
        await sql`update arm_resource_write set rechecked_for=null where environment_id=${env} and version<${job.version} and status='uncertain'`.execute(
          trx,
        );
      await sql`update arm_deployment set status=${job.status},precheck_due_at=null,
        prechecked=prechecked and not exists(select from arm_resource_write where environment_id=${env} and version=${job.version} and status in ('pending','inflight')),verify_started_at=null,verify_due_at=null,error=null where environment_id=${env} and version=${job.version}`.execute(
        trx,
      );
      await auditDeployment(trx, record, tenant, [
        { environment_id: env, version: job.version, status: job.status },
      ]);
    }
    const superseded =
      await sql<DeploymentChange>`update arm_deployment set status='superseded' where environment_id=${env} and version<${job.version} and status in ('queued','running','waiting','failed') and not exists(select from arm_resource_write w where (w.environment_id,w.version)=(arm_deployment.environment_id,arm_deployment.version) and w.status='inflight') returning environment_id,version,status`.execute(
        trx,
      );
    await auditDeployment(trx, record, tenant, superseded.rows);
    // A barrier whose writes before it all succeeded passes their Settle
    // time on to the writes after it and to this Version, as their edges
    // did (issue 221).
    const { rows: ready } = await sql<{
      version: number;
      ids: string[];
    }>`select version,array_agg(id) ids from arm_resource_write where environment_id=${env} and version<${job.version}
      and kind=${memberBarrier} and status='pending' group by version`.execute(
      trx,
    );
    for (const { version, ids } of ready)
      await confirmMemberBarriers(tenant, env, version, ids).execute(trx);
    await sql`update arm_resource_write set status='superseded' where environment_id=${env} and version<${job.version} and status='pending'`.execute(
      trx,
    );
    // An unrelated Commit can confirm an old accepted intent without
    // superseding its Deployment. Give each new Version one read-only probe.
    if (job.status === "failed" && job.latest > job.version) {
      const probes =
        await sql`update arm_resource_write set status='inflight',due_at=clock_timestamp(),rechecked_for=${job.latest}
        where environment_id=${env} and version=${job.version} and status='uncertain'
        and rechecked_for is distinct from ${job.latest} returning id`.execute(
          trx,
        );
      if (probes.rows.length) {
        const resumed =
          await sql<DeploymentChange>`update arm_deployment set status=${job.has_plan ? "running" : "queued"},error=null
          where environment_id=${env} and version=${job.version} returning environment_id,version,status`.execute(
            trx,
          );
        await auditDeployment(trx, record, tenant, resumed.rows);
        job.status = job.has_plan ? "running" : "queued";
      }
    }
    // Preserve materialized plans from earlier workers. At the same Version
    // only an edge into another Environment needs a new representation.
    if (
      job.plan_version === null &&
      job.version === job.latest &&
      ["running", "waiting"].includes(job.status)
    ) {
      const kept =
        await sql`update arm_deployment set plan_version=version where environment_id=${env} and version=${job.version}
        and not exists(select from arm_resource_write w,lateral jsonb_array_elements(w.dependencies) edge
          where w.environment_id=${env} and w.version=${job.version} and exists(select from environment_member m
            join environment e on e.id=m.environment_id where e.tenant_id=${tenant} and e.id<>${env}
            and m.resource='/subscriptions/'||lower(split_part(edge->>'id','/',3))))
        returning version`.execute(trx);
      if (kept.rows.length) job.plan_version = job.version;
    }
    // A plan materialized by a worker without member steps held its
    // dependent writes. Plan it again with the member steps (ADR 0024).
    // Only such plans: every Deployment from before 042 lacks the flag, and
    // a plain Retry of those must keep its plan, payloads and history. A
    // plan that writes the marker onto an ASG adopted in place that ARM has
    // since proven deleted is planned again too: it creates the ASG and joins
    // its members. So is a plan of an earlier release that writes a scale-set
    // interface, which holds the writes behind it and which no Retry can send,
    // and one that creates an NSG with other content than the one that a late
    // apply of a copied pull request put into the Deployed state since.
    const rematerialize =
      job.has_plan &&
      ((!job.member_steps_planned &&
        ((["running", "waiting"].includes(job.status) &&
          job.member_writes_held) ||
          (job.status === "failed" && job.error === memberStepsRequired))) ||
        (["running", "waiting"].includes(job.status) &&
          (job.adopted_asg_gone ||
            job.scale_set_planned ||
            job.created_nsg_known)));
    if (rematerialize && job.status === "failed") {
      const resumed =
        await sql<DeploymentChange>`update arm_deployment set status='running',error=null
        where environment_id=${env} and version=${job.version} and status='failed' returning environment_id,version,status`.execute(
          trx,
        );
      await auditDeployment(trx, record, tenant, resumed.rows);
      job.status = "running";
    }
    // Another Environment that planned the same Version from another Deployed
    // state confirmed a network interface with another target than this plan
    // waits for (issue 245). Plan again from the Deployed state with it.
    const replan =
      rematerialize ||
      (["running", "waiting"].includes(job.status) &&
        (job.plan_version === null ||
          job.plan_version < job.latest ||
          job.peer_target_moved));
    if (job.status !== "queued" && !replan) {
      // 013c marked unsent local descendants failed. Repair them while holding
      // the worker lease; schema migration itself never mutates leased rows.
      if (
        !job.write_order_recorded &&
        ["running", "failed"].includes(job.status)
      ) {
        await sql`update arm_resource_write set status='pending',error=null
          where environment_id=${env} and version=${job.version} and status='failed'
          and error='Dependency failed.' and retry_started_at is null and jsonb_array_length(dependencies)>0`.execute(
          trx,
        );
      }
      return;
    }
    // A later Version gets one read-only reconciliation of an expired intent.
    // Keep the original deadline so a nonterminal monitor cannot start another retry window.
    await sql`update arm_resource_write set status='inflight',due_at=clock_timestamp(),rechecked_for=${job.version}
      where environment_id=${env} and version<${job.version} and status='uncertain'
      and rechecked_for is distinct from ${job.version}`.execute(trx);
    const { rows: unresolved } = await sql<{
      id: string;
      version: number;
      status: "inflight" | "uncertain";
      environment_id: string;
      resource_id: string;
      engine_value:
        WriteState["nsgs"][number] | WriteState["subnets"][number] | null;
    }>`select w.id,w.version,w.environment_id,w.resource_id,w.engine_value,w.status from arm_resource_write w join environment e on e.id=w.environment_id
      where e.tenant_id=${tenant} and (w.version<${job.latest} or (${replan} and w.environment_id=${env} and w.version=${job.version})) and w.status in ('inflight','uncertain')`.execute(
      trx,
    );
    const own = unresolved.find((w) => w.environment_id === env);
    if (own) {
      if (own.status === "uncertain") {
        const failed =
          await sql<DeploymentChange>`update arm_deployment set status='failed',error=${"Previous ARM operation remains unresolved: " + own.resource_id}
          where environment_id=${env} and version=${job.version} returning environment_id,version,status,error`.execute(
            trx,
          );
        await auditDeployment(trx, record, tenant, failed.rows);
      }
      return;
    }
    const version = job.version;
    const planVersion = job.latest;
    await recordDeletedMembers(trx, env, planVersion);
    await seedAdoptedAsgs(trx, tenant, planVersion);
    const {
      stored,
      nsgs,
      envs,
      terraform,
      byNsg,
      bySubnet,
      target,
      resources,
      deployed,
      confirmedMembers,
      desiredMembers,
      adopted,
      members: heldMembers,
      facts,
    } = await deploymentInputs(trx, tenant, planVersion);
    let plan: ReturnType<typeof planWrites>;
    try {
      plan = planWrites(deployed, target, facts);
    } catch (error) {
      // This error also goes to the Environment Audit log. Peer Zones and
      // packet witnesses belong only in a separately scope-filtered projection.
      const cycle = error instanceof WriteOrderError ? error.cycle : null;
      const memberSteps =
        error instanceof MemberStepError
          ? memberStepFailure(error, [
              ...confirmedMembers.members,
              ...desiredMembers.members,
            ])
          : null;
      const reason =
        cycle || memberSteps
          ? "Not orderable."
          : "Incomplete write plan inputs.";
      const failed =
        await sql<DeploymentChange>`update arm_deployment set status='failed',error=${reason},
          write_order_cycle=${cycle ? JSON.stringify(cycle) : null}::jsonb,
          member_step_flows=${memberSteps ? JSON.stringify(memberSteps) : null}::jsonb
          where version=${version} and environment_id=${env} and status=${job.status} returning environment_id,version,status,error`.execute(
          trx,
        );
      await auditDeployment(trx, record, tenant, failed.rows);
      return;
    }
    const instance = await trx
      .selectFrom("nsgfw_instance")
      .select("id")
      .executeTakeFirstOrThrow();
    const owners = new Map(
      resources.map((r) => [r.resource_id.toLowerCase(), r]),
    );
    const policies = new Map(
      nsgs.map((n) => [n.managedNsgId.toLowerCase(), n]),
    );
    const associations = new Map(
      target.subnets.map((s) => [s.subnetId.toLowerCase(), s]),
    );
    const regions = new Map(
      stored.inventory.subnets?.map((s) => [s.id.toLowerCase(), s.region]),
    );
    const timing = await sql<{
      id: string;
      seconds: number;
    }>`select id,(value::text)::int as seconds from version_fact where kind='setting' and id in ('settleSeconds','privateEndpointSettleSeconds')
      and first_version<=${version} and (end_version is null or end_version>${version})`.execute(
      trx,
    );
    const seconds = new Map(timing.rows.map((s) => [s.id, s.seconds]));
    const settle = seconds.get("settleSeconds") ?? 10,
      privateSettle = seconds.get("privateEndpointSettleSeconds") ?? 30;
    // The previous opener may still be waiting on recovery long after its
    // closer aged out of the ordinary confirmation window. Replan with those
    // predecessors too, including when intervening queued Versions never ran.
    const {
      rows: [prior],
    } = await sql<{
      version: number;
      floor: string | null;
      ids: string[];
    }>`select d.version,d.settle_from::text as floor,array(select w.id from arm_resource_write w
        where (w.environment_id,w.version)=(d.environment_id,d.version) and w.status in ('pending','inflight','superseded')) as ids
      from arm_deployment d where d.environment_id=${env} and (d.version<${version} or (${replan} and d.version=${version})) and exists(select from arm_resource_write w
        where (w.environment_id,w.version)=(d.environment_id,d.version) and w.id not like 'overwrite/%') order by d.version desc limit 1`.execute(
      trx,
    );
    const active = prior
      ? (
          await armWriteWaits(trx, tenant, env, prior.version, prior.ids, true)
        ).filter((w) => w.seconds > 0 && w.readyAt !== null)
      : [];
    // For an ambiguous preimage the engine fences all openings behind the
    // latest success. Keep the longest still-active interval on each opener.
    active.sort((a, b) => b.seconds - a.seconds);
    // A barrier that only some writes before it passed shows the writes after
    // it no active wait. Their edges would have (issue 221). An active wait
    // on a barrier after NSG or subnet writes passes those writes on.
    const passed = prior
      ? await passedBarrierWaits(
          trx,
          tenant,
          env,
          prior.version,
          prior.ids,
          active.flatMap((w) =>
            w.dependencyId?.startsWith("barrier:") &&
            w.dependencyVersion === prior.version
              ? [w.dependencyId]
              : [],
          ),
        )
      : { before: [], after: [] };
    const recoveryFloor =
      active.length || passed.after.length ? (prior?.floor ?? null) : null;
    const predecessors = [
      ...active.flatMap((w) =>
        w.dependencyId === null
          ? []
          : [{ id: w.dependencyId, version: w.dependencyVersion }],
      ),
      ...passed.before,
    ];
    // A barrier after NSG or subnet writes succeeded with the last of them,
    // which stand here themselves, within the window or passed on with its
    // active wait; as a member write it would move the Settle floor of every
    // write past them (issue 230).
    const recent = await sql<
      RecentWrite & { version: number }
    >`select w.id,w.version,w.previous_value as previous,w.confirmed_at as "confirmedAt",coalesce(w.succeeded_at,w.confirmed_at) as "succeededAt" from arm_resource_write w join environment e on e.id=w.environment_id
      where e.tenant_id=${tenant} and w.version<=${planVersion} and w.confirmed_at is not null and
        not (w.kind=${memberBarrier} and exists(select from jsonb_array_elements(w.dependencies) d
          where d->>'id' like 'nsg:%' or d->>'id' like 'subnet:%')) and
        (w.confirmed_at>clock_timestamp()-${Math.max(settle, privateSettle)}*interval '1 second'
        or (w.version,w.id) in (select version,id from jsonb_to_recordset(${JSON.stringify(predecessors)}::jsonb) p(version int,id text)))`.execute(
      trx,
    );
    const inherited = remainingSettleDependencies(
      deployed,
      target,
      facts,
      recent.rows,
      settle,
      privateSettle,
    );
    type Dependency = Pick<WriteEdge, "wait" | "crossings"> & {
      id: string;
      seconds: number;
      version?: number;
      peerEnvironment?: string;
      peerResource?: string;
      peerTarget?: unknown;
    };
    const dependencies = new Map<string, Dependency[]>();
    function addDependency(after: string, dep: Dependency) {
      const deps = dependencies.get(after) ?? [];
      deps.push(dep);
      dependencies.set(after, deps);
    }
    // Keep the absolute floor for pending rows consumed by pre-020 workers.
    const due = new Map<string, number>();
    for (const {
      after,
      predecessor,
      wait,
      crossings,
      seconds: plannedSeconds,
    } of inherited) {
      const carried =
        active.find(
          (w) =>
            w.writeId === after &&
            (!crossings.length ||
              (w.dependencyId === predecessor.id &&
                w.dependencyVersion === predecessor.version)),
        ) ??
        (crossings.length
          ? undefined
          : passed.after
              .filter((w) => w.writeId === after)
              .sort((a, b) => b.seconds - a.seconds)[0]);
      const seconds = Math.max(plannedSeconds, carried?.seconds ?? 0);
      const at =
        Math.max(
          (predecessor.succeededAt ?? predecessor.confirmedAt).getTime(),
          recoveryFloor ? Date.parse(recoveryFloor) : 0,
        ) +
        seconds * 1000 +
        1;
      due.set(after, Math.max(at, due.get(after) ?? 0));
      addDependency(after, {
        id: predecessor.id,
        version: predecessor.version,
        wait: carried && carried.seconds > plannedSeconds ? carried.wait : wait,
        crossings,
        seconds,
      });
    }
    // Legacy inherited waits carry only an absolute deadline. Preserve it on
    // the same opener when the predecessor identity cannot be reconstructed.
    const legacy = new Map<string, { seconds: number; confirmedAt: string }>();
    for (const barrier of active) {
      if (barrier.dependencyId !== null || !barrier.readyAt) continue;
      const until = barrier.readyAt.getTime() + 1;
      due.set(barrier.writeId, Math.max(until, due.get(barrier.writeId) ?? 0));
      legacy.set(barrier.writeId, {
        seconds: barrier.seconds,
        confirmedAt: new Date(until - barrier.seconds * 1000).toISOString(),
      });
    }
    const deployedNics = new Map(
      confirmedMembers.members.map((m) => [m.nicId.toLowerCase(), m]),
    );
    const desiredNics = new Map(
      desiredMembers.members.map((m) => [m.nicId.toLowerCase(), m]),
    );
    const members = new Map(
      plan.writes
        .filter((w) => memberWriteKinds.includes(w.kind))
        .map((w) => [
          w.id,
          memberWrite(
            w,
            instance.id,
            version,
            deployedNics,
            desiredNics,
            [...confirmedMembers.asgs, ...desiredMembers.asgs],
            adopted,
          ),
        ]),
    );
    const dependency = (
      before: string,
      wait: WriteEdge["wait"],
      crossings: WriteEdge["crossings"],
    ): Dependency => {
      const seconds =
        wait === "succeeded" ? 0 : wait === "settle" ? settle : privateSettle;
      const resource = before.slice(before.indexOf(":") + 1);
      const member = members.get(before);
      const peer = member
        ? member.environmentId
        : (byNsg.get(resource)?.environmentId ??
          bySubnet.get(resource)?.environmentId ??
          owners.get(resource)?.environment_id);
      const peerTarget = member
        ? (member.value ?? undefined)
        : (policies.get(resource) ?? associations.get(resource));
      return {
        id: before,
        wait,
        crossings,
        seconds,
        ...(peer &&
          peer !== env &&
          peerTarget && {
            peerEnvironment: peer,
            peerResource: resource,
            peerTarget,
          }),
      };
    };
    for (const { before, after, wait, crossings } of plan.edges)
      addDependency(after, dependency(before, wait, crossings));
    const ownerOfWrite = (write: (typeof plan.writes)[number]) =>
      members.get(write.id)?.environmentId ??
      (write.kind === "associateSubnet" ? bySubnet : byNsg).get(
        write.resourceId.toLowerCase(),
      )?.environmentId ??
      owners.get(write.resourceId.toLowerCase())?.environment_id;
    // Issue 221: a barrier is a row of the Environment of the writes after
    // it. It waits for the writes before it to succeed, and the writes after
    // it wait the Settle time from the latest of them.
    const positions = new Map(plan.writes.map((w, i) => [w.id, i]));
    const planned = new Map(plan.writes.map((w) => [w.id, w]));
    const barriers = plan.barriers.flatMap((barrier) =>
      barrierRows(barrier, (id) => {
        const write = planned.get(id);
        return write && ownerOfWrite(write);
      }).map(({ id, owner, after }) => {
        let position = Number.POSITIVE_INFINITY;
        for (const write of after) {
          addDependency(write, dependency(id, barrier.wait, []));
          position = Math.min(position, positions.get(write) ?? 0);
        }
        return {
          region: null,
          previous_value: null,
          due_at: null,
          legacy_settle: null,
          scopes: ["environment:" + owner],
          environment_id: owner,
          id,
          position,
          terraform_step: null,
          resource_id: id,
          kind: memberBarrier,
          target: null,
          engine_value: null,
          member_baseline: null,
          dependencies: barrier.before.map((before) =>
            dependency(before, "succeeded", []),
          ),
        };
      }),
    );
    const terraformSteps = new Map(
      plan.steps.flatMap((step, index) =>
        step.map((id) => [id, index] as const),
      ),
    );
    const splitTerraform = plan.edges.some((edge) => edge.crossings.length > 0);
    // Member steps make every step of a Terraform Environment its own pull
    // request. Deleting a Managed ASG rides in its Environment's last one,
    // unless it waits for an NSG that is only deleted after that (ADR 0010).
    const memberSteps = new Set(
      [...members.values()].flatMap((m) =>
        terraform.has(m.environmentId) ? [m.environmentId] : [],
      ),
    );
    const deferredKinds = new Set(["deleteNsg", "deleteAsg"]);
    const deferred = new Set(
      plan.writes.flatMap((w) => (deferredKinds.has(w.kind) ? [w.id] : [])),
    );
    const afterDeletion = new Set(
      plan.edges.flatMap((e) => (deferred.has(e.before) ? [e.after] : [])),
    );
    const lastSteps = new Map<string, number>();
    for (const write of plan.writes) {
      const owner = ownerOfWrite(write);
      if (!owner || deferred.has(write.id)) continue;
      const step = terraformSteps.get(write.id) ?? 0;
      lastSteps.set(owner, Math.max(step, lastSteps.get(owner) ?? 0));
    }
    const terraformStep = (write: (typeof plan.writes)[number]) => {
      const owner = ownerOfWrite(write);
      if (!owner || !(splitTerraform || memberSteps.has(owner))) return 0;
      const last = lastSteps.get(owner);
      return write.kind === "deleteAsg" &&
        last !== undefined &&
        !afterDeletion.has(write.id)
        ? last
        : (terraformSteps.get(write.id) ?? 0);
    };
    const writes = plan.writes.map((write, position) => {
      const member = members.get(write.id);
      if (member)
        return {
          region: member.region,
          previous_value:
            write.kind === "updateNic"
              ? (deployedNics.get(write.resourceId.toLowerCase()) ?? null)
              : write.kind === "deleteAsg"
                ? (write.asg ?? null)
                : null,
          due_at: due.has(write.id)
            ? new Date(due.get(write.id) ?? 0).toISOString()
            : null,
          legacy_settle: legacy.get(write.id) ?? null,
          scopes: ["environment:" + member.environmentId],
          environment_id: member.environmentId,
          id: write.id,
          position,
          terraform_step: terraform.has(member.environmentId)
            ? terraformStep(write)
            : null,
          resource_id: write.resourceId,
          kind: write.kind,
          target: member.target,
          engine_value: member.value,
          member_baseline: member.baseline,
          dependencies: dependencies.get(write.id) ?? [],
        };
      const id = write.resourceId.toLowerCase(),
        subnet = write.kind === "associateSubnet";
      const zone = (subnet ? bySubnet : byNsg).get(id);
      const previous = owners.get(id);
      const owner = zone?.environmentId ?? previous?.environment_id;
      const baseline = previous?.arm_state;
      const region =
        regions.get(zone?.subnetId.toLowerCase() ?? id) ??
        (baseline?.kind === "nsg" ? baseline.location : null);
      if (!owner) throw new Error("Deployment resource without Environment.");
      const value = subnet ? associations.get(id) : policies.get(id);
      const arm = plannedArmTarget(
        value,
        region,
        instance.id,
        version,
        envs.get(owner) ?? false,
      );
      return {
        region,
        previous_value: previous?.value ?? null,
        due_at: due.has(write.id)
          ? new Date(due.get(write.id) ?? 0).toISOString()
          : null,
        legacy_settle: legacy.get(write.id) ?? null,
        scopes: zone ? zoneScopes([zone]) : ["environment:" + owner],
        environment_id: owner,
        id: write.id,
        position,
        terraform_step: terraformStep(write),
        resource_id: write.resourceId,
        kind: write.kind,
        target: arm,
        engine_value: value ?? null,
        member_baseline: null,
        dependencies: dependencies.get(write.id) ?? [],
      };
    });
    const rows = [...writes, ...barriers];
    // Check both possible outcomes of each unresolved operation. Crossings
    // depend on pairs of Zones, so each ambiguous peer can be examined separately.
    const ownerOf = (resource: string) =>
      byNsg.get(resource)?.environmentId ??
      bySubnet.get(resource)?.environmentId ??
      owners.get(resource)?.environment_id;
    for (const pending of unresolved) {
      const id = pending.resource_id.toLowerCase();
      const park = async () => {
        const hold = { id: pending.id, version: pending.version, planVersion };
        const parked =
          await sql<DeploymentChange>`update arm_deployment set status='waiting',replan_hold=${JSON.stringify(hold)}::jsonb
          where environment_id=${env} and version=${version} returning environment_id,version,status`.execute(
            trx,
          );
        if (job.status !== "waiting")
          await auditDeployment(trx, record, tenant, parked.rows);
      };
      if (ownerOf(id) === env) return park();
      const projected: WriteState = {
        nsgs: deployed.nsgs
          .filter((n) => n.managedNsgId.toLowerCase() !== id)
          .concat(
            pending.engine_value && "managedNsgId" in pending.engine_value
              ? [pending.engine_value]
              : [],
          ),
        subnets: deployed.subnets
          .filter((n) => n.subnetId.toLowerCase() !== id)
          .concat(
            pending.engine_value && "subnetId" in pending.engine_value
              ? [pending.engine_value]
              : [],
          ),
      };
      // During the old operation this peer can move only to its in-flight target.
      const during: WriteState = {
        nsgs: [
          ...target.nsgs.filter(
            (n) =>
              ownerOf(n.managedNsgId.toLowerCase()) !== pending.environment_id,
          ),
          ...projected.nsgs.filter(
            (n) =>
              ownerOf(n.managedNsgId.toLowerCase()) === pending.environment_id,
          ),
        ],
        subnets: [
          ...target.subnets.filter(
            (n) => ownerOf(n.subnetId.toLowerCase()) !== pending.environment_id,
          ),
          ...projected.subnets.filter(
            (n) => ownerOf(n.subnetId.toLowerCase()) === pending.environment_id,
          ),
        ],
      };
      let paired = true;
      try {
        const edges = [
          ...plan.edges,
          ...planWrites(deployed, during, facts).edges,
          ...planWrites(projected, target, facts).edges,
        ];
        const resource = (write: string) => write.slice(write.indexOf(":") + 1);
        paired =
          edges.some((edge) => {
            const before = resource(edge.before);
            const after = resource(edge.after);
            return (
              (before === id && ownerOf(after) === env) ||
              (after === id && ownerOf(before) === env)
            );
          }) ||
          plan.barriers.some(
            ({ before, after }) =>
              (before.some((w) => resource(w) === id) &&
                after.some((w) => ownerOf(resource(w)) === env)) ||
              (after.some((w) => resource(w) === id) &&
                before.some((w) => ownerOf(resource(w)) === env)),
          );
      } catch {
        // A hypothetical state cannot establish independence.
      }
      if (paired) return park();
    }
    const affected = [...new Set(rows.map((w) => w.environment_id))];
    if (affected.length)
      await sql`insert into arm_deployment(environment_id,version)
        select e.id,${planVersion} from environment e where e.id=any(${affected}::uuid[])
        and not exists(select from arm_deployment existing where existing.environment_id=e.id and
          existing.status in ('queued','running','waiting','failed') and not exists(select from arm_deployment newer where newer.environment_id=e.id and newer.version>existing.version))
        on conflict do nothing`.execute(trx);
    const local = rows.filter((w) => w.environment_id === env);
    // Publication can precede an Import baseline or an inflight readback.
    // Check this actual planning baseline too, including a retained older job.
    const held = managedAsgWriteDependencies(
      deployed,
      target,
      heldMembers,
      facts.asgMembers,
      facts.pinnedVnets,
    );
    const heldResources = local
      .filter((w) => held.has(w.resource_id.toLowerCase()))
      .map((w) => w.resource_id.toLowerCase());
    const failHeldWrites = async () => {
      if (heldResources.length)
        await sql`update arm_resource_write set status='failed',error=${memberStepsRequired}
          where environment_id=${env} and version=${version} and status='pending'
          and lower(resource_id)=any(${heldResources}::text[])`.execute(trx);
    };
    if (replan && !rematerialize) {
      await failHeldWrites();
      // The new Commit changes ordering only. Keep this Deployment's local
      // payloads, Version, retry history and original local Settle barriers.
      const updated = local.map(({ id, dependencies }) => ({
        id,
        dependencies,
      }));
      // A stored baseline may match a target while Drift, Handover or a
      // differently named intent invalidates its confirmation. Keep the
      // resource barrier live when the peer still has that same desired state.
      const matchingPeers = resources.flatMap((r) => {
        const id = r.resource_id.toLowerCase();
        const desired = policies.get(id) ?? associations.get(id);
        return r.environment_id !== env &&
          desired &&
          isDeepStrictEqual(desired, r.value)
          ? [id]
          : [];
      });
      // A barrier waits for and holds on the targets of the NSG and subnet
      // writes before it in another Environment, as their edges did. The new
      // Commit replaces those edges: the barrier takes the new target of a
      // write that the new plan orders before a write after it, keeps a peer
      // that still has the same desired state, and no longer waits for the
      // others (issue 230).
      const { rows: peerBefores } = await sql<{
        barrier: string;
        id: string;
        resource: string;
        target: unknown;
      }>`select b.id barrier,dep->>'id' id,dep->>'peerResource' resource,dep->'peerTarget' target from arm_resource_write b
        cross join lateral jsonb_array_elements(b.dependencies) dep
        where b.environment_id=${env} and b.version=${version} and b.kind=${memberBarrier}
          and dep ? 'peerEnvironment' and (dep->>'id' like 'nsg:%' or dep->>'id' like 'subnet:%')`.execute(
        trx,
      );
      if (peerBefores.length) {
        const { rows: afters } = await sql<{
          barrier: string;
          writes: string[];
        }>`select dep.id barrier,array_agg(w.id) writes from arm_resource_write w
          cross join lateral jsonb_to_recordset(w.dependencies) dep(id text,version int,"peerEnvironment" uuid)
          where w.environment_id=${env} and w.version=${version} and dep."peerEnvironment" is null
            and coalesce(dep.version,w.version)=w.version and dep.id=any(${peerBefores.map((p) => p.barrier)}::text[])
          group by dep.id`.execute(trx);
        const after = new Map(
          afters.map((a) => [a.barrier, new Set(a.writes)]),
        );
        const ordered = new Map<string, (readonly string[])[]>();
        const order = (before: string, writes: readonly string[]) => {
          const lists = ordered.get(before) ?? [];
          lists.push(writes);
          ordered.set(before, lists);
        };
        for (const edge of plan.edges) order(edge.before, [edge.after]);
        for (const barrier of plan.barriers)
          for (const before of barrier.before) order(before, barrier.after);
        const matching = new Set(matchingPeers);
        const targets = peerBefores.map(({ barrier, id, resource, target }) => {
          const writes = after.get(barrier);
          const held = (ordered.get(id) ?? []).some((next) =>
            next.some((w) => writes?.has(w)),
          );
          return {
            barrier,
            id,
            target:
              matching.has(resource) &&
              isDeepStrictEqual(owners.get(resource)?.value, target)
                ? target
                : held
                  ? (policies.get(resource) ??
                    associations.get(resource) ??
                    null)
                  : null,
          };
        });
        // A later confirmation of a peer it drops may have started the Settle
        // time of the writes after it again (heldBarriers). They keep it as a
        // witness, as the edges below do.
        const dropped = targets.filter((t) => t.target === null);
        if (dropped.length)
          await sql`with dropped as materialized (
            select t.barrier,dep from jsonb_to_recordset(${JSON.stringify(dropped)}::jsonb) t(barrier text,id text)
            join arm_resource_write b on b.environment_id=${env} and b.version=${version} and b.id=t.barrier
            cross join lateral jsonb_array_elements(b.dependencies) dep
            where dep ? 'peerEnvironment' and dep->>'id'=t.id
          ), witness as (
            select w.id,jsonb_agg(distinct a||jsonb_build_object('confirmedAt',s.confirmed_at,'version',receipt.version,'id',receipt.id)) dependencies
            from arm_resource_write w join arm_deployment job using(environment_id,version)
            cross join lateral jsonb_array_elements(w.dependencies) a
            join dropped x on x.barrier=a->>'id'
            join deployed_state s on s.environment_id=(x.dep->>'peerEnvironment')::uuid
              and lower(s.resource_id)=x.dep->>'peerResource' and s.value=x.dep->'peerTarget'
            left join lateral (select prior.version,prior.id from arm_resource_write prior where prior.id=x.dep->>'id'
              and prior.environment_id=s.environment_id and prior.status='confirmed' and prior.engine_value=s.value
              order by prior.confirmed_at desc limit 1) receipt on true
            where w.environment_id=${env} and w.version=${version} and w.status='pending'
              and not a ? 'peerEnvironment' and coalesce((a->>'version')::int,w.version)=w.version
              and exists(select from peer_write_confirmation proof where proof.environment_id=s.environment_id and proof.resource=lower(s.resource_id))
              and greatest(s.confirmed_at,job.settle_from)+(a->>'seconds')::int*interval '1 second'>statement_timestamp()
            group by w.id
          ) update arm_resource_write w set dependencies=w.dependencies||witness.dependencies from witness
          where w.environment_id=${env} and w.version=${version} and w.id=witness.id`.execute(
            trx,
          );
        await sql`with target as (
          select * from jsonb_to_recordset(${JSON.stringify(targets)}::jsonb) t(barrier text,id text,target jsonb)
        ) update arm_resource_write b set dependencies=(
          select coalesce(jsonb_agg(case when t.id is null then dep else jsonb_set(dep,'{peerTarget}',t.target) end
            order by x.ord),'[]'::jsonb)
          from jsonb_array_elements(b.dependencies) with ordinality x(dep,ord)
          left join target t on t.barrier=b.id and dep ? 'peerEnvironment' and t.id=dep->>'id'
          where t.id is null or t.target is not null)
        where b.environment_id=${env} and b.version=${version} and b.kind=${memberBarrier} and exists(
          select from jsonb_array_elements(b.dependencies) dep join target t on t.barrier=b.id and t.id=dep->>'id'
          where dep ? 'peerEnvironment' and t.target is distinct from dep->'peerTarget')`.execute(
          trx,
        );
      }
      // The writes after a barrier of the new plan wait for it too. Its local
      // writes before are rows of this Deployment.
      const added = local.filter((w) => w.kind === memberBarrier);
      if (added.length)
        await sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,dependencies,due_at,scopes)
          select n.environment_id,${version},n.id,n.position,n.resource_id,n.kind,(select coalesce(jsonb_agg(dep),'[]'::jsonb)
            from jsonb_array_elements(n.dependencies) dep where dep ? 'peerEnvironment' or exists(select from arm_resource_write r
              where r.environment_id=n.environment_id and r.version=${version} and r.id=dep->>'id')),clock_timestamp(),n.scopes
          from jsonb_to_recordset(${JSON.stringify(added)}::jsonb) as n(environment_id uuid,id text,position int,resource_id text,kind text,dependencies jsonb,scopes jsonb)
          on conflict(version,id) do nothing`.execute(trx);
      await sql`with planned as (
        select id,dependencies from jsonb_to_recordset(${JSON.stringify(updated)}::jsonb) n(id text,dependencies jsonb)
      ) update arm_resource_write w set dependencies=(
        select coalesce(jsonb_agg(dep order by dep->>'id',dep->>'version'),'[]'::jsonb) from (
          select dep from jsonb_array_elements(w.dependencies) dep
          where dep ? 'confirmedAt' or (dep->>'peerResource'=any(${matchingPeers}::text[]) and exists(
            select from deployed_state s where s.environment_id=(dep->>'peerEnvironment')::uuid
            and lower(s.resource_id)=dep->>'peerResource' and s.value=dep->'peerTarget'))
            or (not dep ? 'peerEnvironment' and not exists(select from arm_resource_write peer
            where peer.id=dep->>'id' and peer.environment_id<>w.environment_id and peer.version=coalesce((dep->>'version')::int,w.version)))
          union select edge from planned n, lateral jsonb_array_elements(n.dependencies) edge
            where n.id=w.id and (edge ? 'peerEnvironment' or edge ? 'version' or edge->>'id' like 'barrier:%')
          union select (dep-'peerEnvironment'-'peerResource'-'peerTarget') || jsonb_build_object('confirmedAt',s.confirmed_at,
              'version',receipt.version,'id',receipt.id)
            from jsonb_array_elements(w.dependencies) dep join deployed_state s
            on s.environment_id=(dep->>'peerEnvironment')::uuid and lower(s.resource_id)=dep->>'peerResource'
            and s.value=dep->'peerTarget'
            left join lateral (select prior.version,prior.id from arm_resource_write prior where prior.id=dep->>'id'
              and prior.environment_id=s.environment_id and prior.status='confirmed' and prior.engine_value=s.value
              order by prior.confirmed_at desc limit 1) receipt on true
            where not (dep->>'peerResource'=any(${matchingPeers}::text[])) and exists(
              select from peer_write_confirmation proof where proof.environment_id=s.environment_id and proof.resource=lower(s.resource_id))
              and greatest(s.confirmed_at,(select settle_from from arm_deployment d where
              (d.environment_id,d.version)=(w.environment_id,w.version)))+(dep->>'seconds')::int*interval '1 second'>statement_timestamp()
        ) barriers
      ) where environment_id=${env} and version=${version} and status='pending'`.execute(
        trx,
      );
      // The new plan no longer waits for a network interface that the other
      // Environment confirmed with another target, and keeps no witness of
      // it: that confirmation can come from an Overwrite or a Drift poll,
      // without a write among the recent ones above. Every write here starts
      // its Settle time again, so none starts earlier than its edge would
      // have (issue 245).
      await sql`update arm_deployment set plan_version=${planVersion},
        settle_from=case when ${job.peer_target_moved} then greatest(settle_from,clock_timestamp()) else settle_from end
        where environment_id=${env} and version=${version}`.execute(trx);
      await auditDeployment(trx, record, tenant, [
        { environment_id: env, version, status: "replanned" },
      ]);
      return;
    }
    for (let offset = 0; offset < local.length; offset += 100) {
      // Replanning a held plan replaces its unsent rows in place.
      await sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,target,engine_value,dependencies,previous_value,due_at,scopes,legacy_settle,region,member_baseline,terraform_step)
        select environment_id,${version},id,position,resource_id,kind,target,engine_value,dependencies,previous_value,coalesce(due_at,clock_timestamp()),scopes,legacy_settle,region,member_baseline,terraform_step
        from jsonb_to_recordset(${JSON.stringify(local.slice(offset, offset + 100))}::jsonb)
          as w(environment_id uuid,id text,position int,resource_id text,kind text,target jsonb,engine_value jsonb,dependencies jsonb,previous_value jsonb,due_at timestamptz,scopes jsonb,legacy_settle jsonb,region text,member_baseline jsonb,terraform_step int)
        on conflict(version,id) do update set position=excluded.position,resource_id=excluded.resource_id,kind=excluded.kind,
          target=excluded.target,engine_value=excluded.engine_value,dependencies=excluded.dependencies,previous_value=excluded.previous_value,
          due_at=excluded.due_at,scopes=excluded.scopes,legacy_settle=excluded.legacy_settle,region=excluded.region,member_baseline=excluded.member_baseline,terraform_step=excluded.terraform_step,
          status='pending',error=null,attempts=0,retry_started_at=null,operation=null,accepted=false
        where ${rematerialize} and arm_resource_write.environment_id=excluded.environment_id
          and arm_resource_write.status in ('pending','failed','superseded')`.execute(
        trx,
      );
    }
    await failHeldWrites();
    if (rematerialize)
      await sql`update arm_resource_write set status='superseded' where environment_id=${env} and version=${version}
        and id not like 'overwrite/%' and not (id=any(${local.map((w) => w.id)}::text[]))
        and (status='pending' or (status='failed' and error in (${memberStepsRequired},'Dependency failed.')) or ${unsentScaleSetWrite})`.execute(
        trx,
      );
    const started =
      await sql<DeploymentChange>`update arm_deployment set status='running',plan_version=${planVersion},write_order_recorded=true,prechecked=false,precheck_due_at=null,
        member_steps_planned=true,error=null,settle_sweep_active=true,settle_from=greatest(settle_from,${workerStartedAt}::timestamptz,
          ${recoveryFloor}::timestamptz,case when ${job.peer_target_moved} then clock_timestamp() end)
          where environment_id=${env} and version=${version} and (status='queued' or ${rematerialize})
          returning environment_id,version,status`.execute(trx);
    await auditDeployment(trx, record, tenant, started.rows);
  });
}
