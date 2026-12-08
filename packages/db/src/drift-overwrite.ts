import { isDeepStrictEqual } from "node:util";
import { sql, type Kysely, type RawBuilder } from "kysely";
import type { Database } from "./index.js";
import { recoveryStatus } from "./instance-recovery.js";
import { auditTransaction, zoneScopes } from "./audit-log.js";
import {
  lockAccess,
  sessionGrants,
  scopeNodes,
  committedZonePath,
  type AccessActor,
} from "./access.js";
import { hasRole } from "@nsgfw/model/access";
import { publicationLock } from "./deployment-plan.js";
import { deployedArmCheckpoint } from "./deployed-arm-checkpoint.js";
import type { Zone } from "@nsgfw/model";
import type { LeaseGuard } from "./deployment-lease.js";
import { auditDeployment } from "./deployment-audit.js";
import { memberBarrier } from "./arm-write-waits.js";
import { ruleBaseAsgPairs } from "./external-asg.js";
import {
  driftZones,
  memberDriftBaseline,
  memberOverwriteHeld,
  memberZones,
  nsgOverwriteHeld,
  planMemberOverwrite,
  restorable,
  touchesPairedAsg,
  unmarkedAsgDrift,
  vnetMemberDrift,
  type MemberDrift,
  type MemberFacts,
  type MemberOverwrite,
} from "./member-drift.js";

type Db = Kysely<Database>;
const key = (id: string) => id.toLowerCase();

/** Why an Overwrite request waits: NSG Drift or unfinished writes in the
 * VNet of a membership Overwrite, membership Drift or writes in the VNet of
 * an NSG Overwrite, a worker that cannot run member Overwrites, or a Managed
 * ASG of the Overwrite that an External ASG object also references. */
export type OverwriteRefusal =
  "vnetNsgBusy" | "vnetMemberBusy" | "workerUpgrade" | "asgObjectPair";
export type OverwriteResult =
  number | { status: 409; reason: OverwriteRefusal };

/** The current Zones that decide about the Drift of one resource. A
 * membership Overwrite restores every network interface with membership
 * Drift in its VNet, so with `group` it needs the Zones of all of them. */
async function overwriteTarget(
  db: Db,
  tenant: string,
  env: string,
  id: string,
  automatic: boolean,
  group: boolean,
) {
  const {
    rows: [drift],
  } = await sql<{
    kind: string;
    member: MemberFacts | null;
  }>`select kind,member from resource_drift where environment_id=${env} and resource_id=${id}
    order by kind limit 1`.execute(db);
  const zones = (
    await sql<{
      value: Zone;
    }>`select z.value from rule_base_value z join environment e on e.id::text=z.value->>'environmentId'
      where z.kind='zone' and z.end_version is null and e.id=${env} and e.tenant_id=${tenant}
      and (${!automatic} or e.automatic_overwrite)`.execute(db)
  ).rows.map((r) => r.value);
  const kind = drift?.kind ?? "nsg";
  // Membership is never overwritten automatically (ADR 0026).
  if (automatic && (kind === "asg" || kind === "nic"))
    return { kind, zones: [], members: null };
  const own = driftZones(zones, {
    environmentId: env,
    resourceId: id,
    kind,
    member: drift?.member ?? null,
  });
  const vnet = drift?.member?.vnetId;
  if (kind !== "nic" || !group || !vnet)
    return { kind, zones: own, members: null, vnet };
  const members = await vnetMemberDrift(db, env, vnet);
  const owners = new Map(own.map((z) => [z.id, z]));
  for (const member of members.filter(restorable))
    for (const zone of memberZones(zones, env, member.member))
      owners.set(zone.id, zone);
  return { kind, zones: [...owners.values()], members, vnet };
}

async function held(db: Db, condition: RawBuilder<boolean>) {
  return (await sql`select where ${condition}`.execute(db)).rows.length > 0;
}

export interface OverwriteSelection {
  environmentId: string;
  resourceId: string;
  checkedAt: string;
  recoveryConfirmed?: boolean;
  recoverySince?: string;
}
export async function requestOverwrite(
  db: Db,
  tenant: string,
  actor: (AccessActor & { name: string }) | null,
  selection: OverwriteSelection,
): Promise<OverwriteResult> {
  const { environmentId: env, resourceId: id, checkedAt } = selection;
  return auditTransaction(db, async (trx, record) => {
    await lockAccess(trx);
    await publicationLock.execute(trx);
    const recovery = await recoveryStatus(trx);
    if (
      !recovery.checkComplete ||
      recovery.identityDecisionRequired ||
      (recovery.mode === "recovery") !== !!selection.recoveryConfirmed ||
      selection.recoverySince !== (recovery.since ?? undefined)
    )
      return 409;
    const target = await overwriteTarget(trx, tenant, env, id, false, true);
    const zones = target.zones;
    if (!zones.length) return 404;
    if (actor) {
      const grants = await sessionGrants(trx, tenant, actor),
        nodes = await scopeNodes(trx, tenant);
      if (
        selection.recoveryConfirmed &&
        !hasRole(grants, "admin", ["instance"])
      )
        return 403;
      if (
        !zones.some((z) =>
          hasRole(grants, "viewer", committedZonePath(nodes, z)),
        )
      )
        return 404;
      if (
        !zones.every((z) =>
          hasRole(grants, "editor", committedZonePath(nodes, z)),
        )
      )
        return 403;
    }
    const member = target.kind === "asg" || target.kind === "nic";
    if (member) {
      const paired = new Set((await ruleBaseAsgPairs(trx)).map((p) => p.asgId));
      if (
        paired.size &&
        (target.kind === "asg"
          ? paired.has(key(id))
          : (target.members ?? [])
              .filter(restorable)
              .some((m) => touchesPairedAsg(m, paired)))
      )
        return { status: 409, reason: "asgObjectPair" };
    }
    const vnets = new Set(
      member
        ? target.vnet
          ? [key(target.vnet)]
          : []
        : zones.map((z) => key(z.vnetId)),
    );
    if (target.kind === "nic" || !member)
      for (const vnet of vnets)
        if (
          await held(
            trx,
            member
              ? memberOverwriteHeld(sql`${env}::uuid`, vnet)
              : nsgOverwriteHeld(sql`${env}::uuid`, vnet),
          )
        )
          return {
            status: 409,
            reason: member ? "vnetNsgBusy" : "vnetMemberBusy",
          };
    // A worker without member Overwrites would drop the request (047).
    if (member && (await held(trx, sql`member_overwrite_held(${env}::uuid)`)))
      return { status: 409, reason: "workerUpgrade" };
    const restored = (target.members ?? []).filter(restorable);
    if (target.members?.some((m) => !m.current)) return 409;
    const reviewed =
      target.kind === "nic"
        ? restored.map(({ resourceId, baseline, differences }) => ({
            resourceId,
            baseline,
            differences,
          }))
        : null;
    const principal: AccessActor | null =
      actor === null
        ? null
        : "sessionHash" in actor
          ? { id: actor.id, sessionHash: actor.sessionHash }
          : {
              id: actor.id,
              tenantId: actor.tenantId,
              instanceAdmin: actor.instanceAdmin,
              expiresAt: actor.expiresAt,
              kind: actor.kind,
            };
    const scopes = [...new Set(zoneScopes(zones))];
    // Only a membership Overwrite writes the reviewed members, so an NSG
    // Overwrite needs no grant on that column.
    const result = await sql<{
      id: string;
    }>`insert into drift_overwrite(environment_id,version,resource_id,baseline,differences,scopes,actor_name,actor,recovery_confirmed,automatic,replaces${reviewed ? sql`,members` : sql``})
      select e.id,j.version,d.resource_id,d.baseline,d.differences,${JSON.stringify(scopes)}::jsonb,${actor?.name ?? "nsgfw"},${JSON.stringify(selection.recoveryConfirmed && principal ? { ...principal, recoverySince: recovery.since } : principal)}::jsonb,${!!actor && selection.recoveryConfirmed === true},${!actor},pending.id${reviewed ? sql`,${JSON.stringify(reviewed)}::jsonb` : sql``}
      from environment e join drift_check c on c.environment_id=e.id join resource_drift d on d.environment_id=e.id
      cross join lateral(select version,status from arm_deployment where environment_id=e.id order by version desc limit 1) j
      left join drift_overwrite pending on pending.environment_id=e.id and pending.resource_id=d.resource_id and (not pending.consumed or (pending.automatic and exists(select from arm_resource_write waiting where waiting.environment_id=e.id and waiting.id='overwrite/'||pending.id and waiting.status='pending' and waiting.attempts=0)))
      where (pending.id is null or (pending.automatic and ${!!actor && selection.recoveryConfirmed === true})) and e.id=${env} and e.tenant_id=${tenant} and e.inventory='verified' and e.deployment_mode='ARM' and not c.unavailable
      and not exists(select from recovery_handover h where h.environment_id=e.id and h.confirmed_at is null)
      and j.status in ('deployed','failed','waiting') and d.resource_id=${id} and d.checked_at=${checkedAt}::timestamptz
      and ((d.kind in ('subnet','nsg') and d.baseline->>'kind' in ('subnet','nsg') and exists(select from deployed_state s
          where s.environment_id=e.id and s.kind=d.kind and lower(s.resource_id)=d.resource_id and ${deployedArmCheckpoint}=d.baseline))
        or (d.kind in ('asg','nic') and ${!!actor} and ${memberDriftBaseline}=d.baseline and d.member->>'privateEndpoint' is null
          and not (d.kind='nic' and d.differences @> '[{"field":"resource"}]'::jsonb) and not ${unmarkedAsgDrift}))
      and (d.kind<>'subnet' or d.differences->0->>'field'='networkSecurityGroup')
      and (${!!actor} or (d.kind in ('nsg','subnet') and e.automatic_overwrite and (d.kind='subnet' or not exists(select from jsonb_array_elements(d.differences) diff where diff->>'field' not like 'tags/%' or diff->>'azure'<>'null')) and not exists(select from drift_overwrite old
        where old.environment_id=e.id and old.resource_id=d.resource_id and old.automatic and old.requested_at>now()-interval '24 hours')))
      and not exists(select from arm_resource_write w where w.environment_id=e.id and lower(w.resource_id)=d.resource_id and w.status in ('pending','inflight','uncertain') and not coalesce(w.id='overwrite/'||pending.id and w.status='pending' and w.attempts=0,false)
        and not (d.kind in ('asg','nic') and w.status='pending' and w.id not like 'overwrite/%' and exists(select from arm_deployment fd
          where fd.environment_id=w.environment_id and fd.version=w.version and fd.status='failed')))
      and not exists(select from drift_overwrite used where used.environment_id=e.id and used.resource_id=d.resource_id and not used.automatic and used.consumed and used.requested_at>=d.checked_at)
      on conflict do nothing returning id`.execute(trx);
    if (!result.rows.length) return 409;
    // A membership Overwrite names every network interface it restores.
    const subjects = reviewed
      ? [id, ...reviewed.map((r) => r.resourceId).filter((r) => r !== id)]
      : [id];
    for (const subject of subjects)
      record({
        tenantId: tenant,
        actorId: actor?.id ?? "nsgfw",
        actor: actor?.name ?? "nsgfw",
        kind: actor ? "deployments" : "automatic",
        action: "overwriteDrift",
        subject,
        reason:
          subject === id
            ? "Restore confirmed Deployed state."
            : "Restore confirmed Deployed state with the Overwrite of " +
              id +
              ".",
        scopes,
        result: "queued",
      });
    return 202;
  });
}

export async function dispatchOverwrites(
  db: Db,
  env: string,
  guard: LeaseGuard,
  recoveryOnly: boolean,
) {
  await auditTransaction(db, async (trx, record) => {
    await publicationLock.execute(trx);
    await guard(trx);
    // The manual request carries fresh evidence and principal. Retire the unsent
    // automatic request under the same publication lock, even during Recovery.
    await sql`update drift_overwrite old set consumed=true from drift_overwrite replacement where old.environment_id=${env} and replacement.replaces=old.id and old.automatic and not old.consumed`.execute(
      trx,
    );
    await sql`update arm_resource_write w set status='superseded' from drift_overwrite replacement where replacement.environment_id=${env} and not replacement.consumed and replacement.replaces is not null and w.environment_id=replacement.environment_id and w.id='overwrite/'||replacement.replaces and w.status='pending' and w.attempts=0`.execute(
      trx,
    );
    // A member step cannot follow a write it depends on that failed.
    for (;;) {
      const blocked = await sql<{
        environment_id: string;
        version: number;
        status: string;
        error: string;
        resource: { id: string; kind: string; scopes: string[] };
        tenant: string;
      }>`update arm_resource_write w set status='failed',error='Dependency failed.' from environment e
        where w.environment_id=${env} and e.id=w.environment_id and w.id like 'overwrite/%' and w.status='pending'
        and exists(select from jsonb_array_elements(w.dependencies) dependency join arm_resource_write first
          on first.environment_id=w.environment_id and first.version=w.version and first.id=dependency->>'id'
          where first.status in ('failed','superseded'))
        returning w.environment_id,w.version,w.status,w.error,e.tenant_id tenant,jsonb_build_object('id',w.resource_id,'kind',w.kind,'scopes',w.scopes) resource`.execute(
        trx,
      );
      if (!blocked.rows.length) break;
      // A member-step barrier writes nothing (issue 221).
      for (const { tenant, ...change } of blocked.rows)
        if (change.resource.kind !== memberBarrier)
          await auditDeployment(trx, record, tenant, [change]);
    }
    const pending = await sql<{
      id: string;
      tenant: string;
      resource: string;
      scopes: string[];
      kind: string | null;
      vnet: string | null;
    }>`select q.id,e.tenant_id tenant,q.resource_id resource,q.scopes,
      (select d.kind from resource_drift d where d.environment_id=q.environment_id and d.resource_id=q.resource_id order by d.kind limit 1) kind,
      (select lower(z.value->>'vnetId') from rule_base_value z where z.kind='zone' and z.end_version is null and z.value->>'environmentId'=q.environment_id::text
        and q.resource_id in (lower(z.value->>'managedNsgId'),lower(z.value->>'subnetId')) limit 1) vnet
      from drift_overwrite q join environment e on e.id=q.environment_id where environment_id=${env} and not consumed and (not ${recoveryOnly} or recovery_confirmed) order by requested_at for update of q`.execute(
      trx,
    );
    for (const { id, tenant, resource, scopes, kind, vnet } of pending.rows) {
      const failed = (reason: string) => {
        record({
          tenantId: tenant,
          actorId: "nsgfw",
          actor: "nsgfw",
          kind: "failed",
          action: "overwriteDrift",
          subject: resource,
          reason,
          result: "superseded",
          scopes,
        });
      };
      if (kind === "asg" || kind === "nic") {
        const failure = await dispatchMemberOverwrite(trx, tenant, id);
        if (failure) failed(failure);
        await sql`update drift_overwrite set consumed=true where id=${id}`.execute(
          trx,
        );
        continue;
      }
      if (
        vnet &&
        (await held(trx, nsgOverwriteHeld(sql`${env}::uuid`, vnet)))
      ) {
        failed(
          "Membership Drift or membership writes are open in the same VNet.",
        );
        await sql`update drift_overwrite set consumed=true where id=${id}`.execute(
          trx,
        );
        continue;
      }
      const result =
        await sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,target,engine_value,previous_value,dependencies,scopes,region)
        select q.environment_id,q.version,'overwrite/'||q.id,1+coalesce((select max(position) from arm_resource_write where environment_id=q.environment_id and version=q.version),-1),
        q.resource_id,case d.kind when 'subnet' then 'associateSubnet' else 'updateNsg' end,q.baseline,s.value,s.value,'[]',q.scopes,(select w.region from arm_resource_write w where w.environment_id=e.id and lower(w.resource_id)=q.resource_id and w.status='confirmed' and w.region is not null order by w.confirmed_at desc nulls last limit 1)
        from drift_overwrite q join resource_drift d using(environment_id,resource_id) join environment e on e.id=q.environment_id
        join deployed_state s on s.environment_id=e.id and s.kind=d.kind and lower(s.resource_id)=q.resource_id
        join arm_deployment j on j.environment_id=e.id and j.version=q.version
        where q.id=${id} and not managed_asg_overwrite_held(q.environment_id)
        and d.baseline=q.baseline and d.differences=q.differences and ${deployedArmCheckpoint}=q.baseline
        and j.status in ('deployed','failed','waiting') and (not q.automatic or e.automatic_overwrite) and not exists(select from arm_resource_write active where active.environment_id=e.id and lower(active.resource_id)=q.resource_id and active.status in ('pending','inflight','uncertain')) and not exists(select from arm_deployment where environment_id=e.id and version>j.version)
        returning id`.execute(trx);
      if (!result.rows.length)
        failed(
          "The reviewed Drift, Environment or Deployment changed before dispatch.",
        );
      await sql`update drift_overwrite set consumed=true where id=${id}`.execute(
        trx,
      );
    }
  });
}

export async function overwriteStillAllowed(
  db: Db,
  tenant: string,
  env: string,
  id: string,
  actor: AccessActor | null,
) {
  const { zones } = await overwriteTarget(
    db,
    tenant,
    env,
    id.toLowerCase(),
    !actor,
    false,
  );
  if (!zones.length || !actor) return zones.length > 0;
  const grants = await sessionGrants(db, tenant, actor),
    nodes = await scopeNodes(db, tenant);
  return zones.every((z) =>
    hasRole(grants, "editor", committedZonePath(nodes, z)),
  );
}

const changed =
  "The reviewed Drift, Environment or Deployment changed before dispatch.";

/** Materialize a membership Overwrite as member-step writes (ADR 0024). The
 * Drift, its Deployed checkpoint and the Deployment must still be those the
 * person reviewed, and so must the membership Drift of the VNet. */
async function dispatchMemberOverwrite(trx: Db, tenant: string, id: string) {
  const {
    rows: [selected],
  } = await sql<
    MemberOverwrite & {
      members: Omit<MemberDrift, "member">[] | null;
    }
  >`
    select q.id,q.environment_id "environmentId",q.version,q.resource_id "resourceId",d.kind,q.baseline,q.differences,q.scopes,d.member,q.members,
      (select m.value from deployed_member m where m.environment_id=q.environment_id and m.kind=d.kind and lower(m.resource_id)=q.resource_id limit 1) value,
      (select i.id from nsgfw_instance i) instance
    from drift_overwrite q join resource_drift d using(environment_id,resource_id) join environment e on e.id=q.environment_id
    join arm_deployment j on j.environment_id=e.id and j.version=q.version
    where q.id=${id} and not q.automatic and not managed_asg_overwrite_held(q.environment_id) and d.kind in ('asg','nic')
      and d.baseline=q.baseline and d.differences=q.differences and ${memberDriftBaseline}=q.baseline
      and j.status in ('deployed','failed','waiting')
      and not exists(select from arm_resource_write active where active.environment_id=e.id and lower(active.resource_id)=q.resource_id and active.status in ('pending','inflight','uncertain')
        and not (active.status='pending' and active.id not like 'overwrite/%' and exists(select from arm_deployment fd
          where fd.environment_id=active.environment_id and fd.version=active.version and fd.status='failed')))
      and not exists(select from arm_deployment where environment_id=e.id and version>j.version)`.execute(
    trx,
  );
  if (!selected) return changed;
  let drifts: MemberDrift[] = [];
  if (selected.kind === "nic") {
    const vnet =
      selected.member && "vnetId" in selected.member
        ? selected.member.vnetId
        : null;
    if (!vnet) return "Incomplete write plan inputs.";
    if (
      await held(
        trx,
        memberOverwriteHeld(sql`${selected.environmentId}::uuid`, vnet, id),
      )
    )
      return "NSG Drift or unfinished writes are open in the same VNet.";
    const rows = await vnetMemberDrift(trx, selected.environmentId, vnet);
    const reviewed = selected.members ?? [
      {
        resourceId: selected.resourceId,
        baseline: selected.baseline,
        differences: selected.differences,
      },
    ];
    const restored = rows
      .filter(restorable)
      .map(({ resourceId, baseline, differences }) => ({
        resourceId,
        baseline,
        differences,
      }));
    const order = (list: readonly { resourceId: string }[]) =>
      [...list].sort((a, b) => a.resourceId.localeCompare(b.resourceId));
    if (
      rows.some((r) => !r.current) ||
      !isDeepStrictEqual(order(restored), order(reviewed))
    )
      return changed;
    drifts = rows.map(({ resourceId, baseline, differences, member }) => ({
      resourceId,
      baseline,
      differences,
      member,
    }));
  }
  const paired = new Set((await ruleBaseAsgPairs(trx)).map((p) => p.asgId));
  if (
    paired.size &&
    (selected.kind === "asg"
      ? touchesPairedAsg(selected, paired)
      : drifts.filter(restorable).some((d) => touchesPairedAsg(d, paired)))
  )
    return "An External ASG object references a Managed ASG of this Overwrite.";
  const planned = await planMemberOverwrite(trx, tenant, selected, drifts);
  if (typeof planned === "string") return planned;
  const rows = planned.map((write, index) => ({ ...write, offset: index }));
  const inserted =
    await sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,target,engine_value,previous_value,member_baseline,dependencies,scopes,region)
    select ${selected.environmentId}::uuid,${selected.version},w.id,1+w."offset"+coalesce((select max(position) from arm_resource_write
      where environment_id=${selected.environmentId}::uuid and version=${selected.version}),-1),w.resource_id,w.kind,w.target,w.engine_value,w.previous_value,
      w.member_baseline,w.dependencies,${JSON.stringify(selected.scopes)}::jsonb,w.region
    from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as w(id text,"offset" int,resource_id text,kind text,target jsonb,engine_value jsonb,previous_value jsonb,member_baseline jsonb,dependencies jsonb,region text)
    returning id`.execute(trx);
  return inserted.rows.length === rows.length ? null : changed;
}

export async function dueRecoveryOverwrites(db: Db, tenant: string) {
  return (
    await sql<{
      id: string;
      tenant_id: string;
    }>`select distinct e.id,e.tenant_id from drift_overwrite q join environment e on e.id=q.environment_id
 left join arm_resource_write w on w.environment_id=e.id and (w.id='overwrite/'||q.id or w.id like 'overwrite/'||q.id||'/%')
 where e.tenant_id=${tenant} and e.deployment_mode='ARM' and q.recovery_confirmed and (not q.consumed or (w.status in ('pending','inflight') and w.due_at<=now()))`.execute(
      db,
    )
  ).rows;
}
