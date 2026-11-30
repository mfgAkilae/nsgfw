import { sql, type Kysely } from "kysely";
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

type Db = Kysely<Database>;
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
) {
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
    const zones = (
      await sql<{
        value: Zone;
      }>`select z.value from rule_base_value z join environment e on e.id::text=z.value->>'environmentId'
      where z.kind='zone' and z.end_version is null and e.id=${env} and e.tenant_id=${tenant}
      and ${id} in (lower(z.value->>'managedNsgId'),lower(z.value->>'subnetId'))`.execute(
        trx,
      )
    ).rows.map((r) => r.value);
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
    const result = await sql<{
      id: string;
    }>`insert into drift_overwrite(environment_id,version,resource_id,baseline,differences,scopes,actor_name,actor,recovery_confirmed,automatic,replaces)
      select e.id,j.version,d.resource_id,d.baseline,d.differences,${JSON.stringify(scopes)}::jsonb,${actor?.name ?? "nsgfw"},${JSON.stringify(selection.recoveryConfirmed && principal ? { ...principal, recoverySince: recovery.since } : principal)}::jsonb,${!!actor && selection.recoveryConfirmed === true},${!actor},pending.id
      from environment e join drift_check c on c.environment_id=e.id join resource_drift d on d.environment_id=e.id
      join deployed_state s on s.environment_id=e.id and s.kind=d.kind and lower(s.resource_id)=d.resource_id
      cross join lateral(select version,status from arm_deployment where environment_id=e.id order by version desc limit 1) j
      left join drift_overwrite pending on pending.environment_id=e.id and pending.resource_id=d.resource_id and (not pending.consumed or (pending.automatic and exists(select from arm_resource_write waiting where waiting.environment_id=e.id and waiting.id='overwrite/'||pending.id and waiting.status='pending' and waiting.attempts=0)))
      where (pending.id is null or (pending.automatic and ${!!actor && selection.recoveryConfirmed === true})) and e.id=${env} and e.tenant_id=${tenant} and e.inventory='verified' and e.deployment_mode='ARM' and not c.unavailable
      and not exists(select from recovery_handover h where h.environment_id=e.id and h.confirmed_at is null)
      and j.status in ('deployed','failed','waiting') and d.resource_id=${id} and d.checked_at=${checkedAt}::timestamptz
      and ${deployedArmCheckpoint}=d.baseline and d.baseline->>'kind' in ('subnet','nsg')
      and (d.kind<>'subnet' or d.differences->0->>'field'='networkSecurityGroup')
      and (${!!actor} or (e.automatic_overwrite and (d.kind='subnet' or not exists(select from jsonb_array_elements(d.differences) diff where diff->>'field' not like 'tags/%' or diff->>'azure'<>'null')) and not exists(select from drift_overwrite old
        where old.environment_id=e.id and old.resource_id=d.resource_id and old.automatic and old.requested_at>now()-interval '24 hours')))
      and not exists(select from arm_resource_write w where w.environment_id=e.id and lower(w.resource_id)=d.resource_id and w.status in ('pending','inflight','uncertain') and not coalesce(w.id='overwrite/'||pending.id and w.status='pending' and w.attempts=0,false))
      and not exists(select from drift_overwrite used where used.environment_id=e.id and used.resource_id=d.resource_id and not used.automatic and used.consumed and used.requested_at>=d.checked_at)
      on conflict do nothing returning id`.execute(trx);
    if (!result.rows.length) return 409;
    record({
      tenantId: tenant,
      actorId: actor?.id ?? "nsgfw",
      actor: actor?.name ?? "nsgfw",
      kind: actor ? "deployments" : "automatic",
      action: "overwriteDrift",
      subject: id,
      reason: "Restore confirmed Deployed state.",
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
    const pending = await sql<{
      id: string;
      tenant: string;
      resource: string;
      scopes: string[];
    }>`select q.id,e.tenant_id tenant,q.resource_id resource,q.scopes from drift_overwrite q join environment e on e.id=q.environment_id where environment_id=${env} and not consumed and (not ${recoveryOnly} or recovery_confirmed) order by requested_at for update of q`.execute(
      trx,
    );
    for (const { id, tenant, resource, scopes } of pending.rows) {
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
        record({
          tenantId: tenant,
          actorId: "nsgfw",
          actor: "nsgfw",
          kind: "failed",
          action: "overwriteDrift",
          subject: resource,
          reason:
            "The reviewed Drift, Environment or Deployment changed before dispatch.",
          result: "superseded",
          scopes,
        });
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
  const zones = (
    await sql<{
      value: Zone;
    }>`select z.value from rule_base_value z join environment e on e.id::text=z.value->>'environmentId'
 where z.kind='zone' and z.end_version is null and e.id=${env} and e.tenant_id=${tenant}
 and ${id} in (lower(z.value->>'managedNsgId'),lower(z.value->>'subnetId'))
 and (${!!actor} or e.automatic_overwrite)`.execute(db)
  ).rows;
  if (!zones.length || !actor) return zones.length > 0;
  const grants = await sessionGrants(db, tenant, actor),
    nodes = await scopeNodes(db, tenant);
  return zones.every((z) =>
    hasRole(grants, "editor", committedZonePath(nodes, z.value)),
  );
}

export async function dueRecoveryOverwrites(db: Db, tenant: string) {
  return (
    await sql<{
      id: string;
      tenant_id: string;
    }>`select distinct e.id,e.tenant_id from drift_overwrite q join environment e on e.id=q.environment_id
 left join arm_resource_write w on w.environment_id=e.id and w.id='overwrite/'||q.id
 where e.tenant_id=${tenant} and e.deployment_mode='ARM' and q.recovery_confirmed and (not q.consumed or (w.status in ('pending','inflight') and w.due_at<=now()))`.execute(
      db,
    )
  ).rows;
}
