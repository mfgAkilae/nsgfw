import { sql, type Kysely } from "kysely";
import type { Database } from "./index.js";
import type { DriftDifference } from "@nsgfw/model/deployments";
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
    }>`insert into drift_overwrite(environment_id,version,resource_id,baseline,differences,scopes,actor,recovery_confirmed,automatic)
      select e.id,j.version,d.resource_id,d.baseline,d.differences,${JSON.stringify(scopes)}::jsonb,${JSON.stringify(principal)}::jsonb,${!!actor && selection.recoveryConfirmed === true},${!actor}
      from environment e join drift_check c on c.environment_id=e.id join resource_drift d on d.environment_id=e.id
      join deployed_state s on s.environment_id=e.id and s.kind=d.kind and lower(s.resource_id)=d.resource_id
      cross join lateral(select version,status from arm_deployment where environment_id=e.id order by version desc limit 1) j
      where e.id=${env} and e.tenant_id=${tenant} and e.inventory='verified' and not c.unavailable
      and j.status='deployed' and d.resource_id=${id} and d.checked_at=${checkedAt}::timestamptz
      and ${deployedArmCheckpoint}=d.baseline and d.baseline->>'kind' in ('subnet','nsg')
      and (d.kind<>'subnet' or d.differences->0->>'field'='networkSecurityGroup')
      and (${!!actor} or (e.automatic_overwrite and d.kind='subnet' and not exists(select from drift_overwrite old
        where old.environment_id=e.id and old.resource_id=d.resource_id and old.automatic and old.requested_at>now()-interval '24 hours')))
      and not exists(select from arm_resource_write w where w.environment_id=e.id and lower(w.resource_id)=d.resource_id and w.status in ('pending','inflight','uncertain'))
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
) {
  await db.transaction().execute(async (trx) => {
    await publicationLock.execute(trx);
    await guard(trx);
    const pending = await sql<{
      id: string;
    }>`select id from drift_overwrite where environment_id=${env} and not consumed order by requested_at for update`.execute(
      trx,
    );
    for (const { id } of pending.rows) {
      await sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,target,engine_value,previous_value,dependencies,scopes)
        select q.environment_id,q.version,'overwrite/'||q.id,1+coalesce((select max(position) from arm_resource_write where environment_id=q.environment_id and version=q.version),-1),
        q.resource_id,case d.kind when 'subnet' then 'associateSubnet' else 'updateNsg' end,q.baseline,s.value,s.value,'[]',q.scopes
        from drift_overwrite q join resource_drift d using(environment_id,resource_id) join environment e on e.id=q.environment_id
        join deployed_state s on s.environment_id=e.id and s.kind=d.kind and lower(s.resource_id)=q.resource_id
        join arm_deployment j on j.environment_id=e.id and j.version=q.version
        where q.id=${id} and d.baseline=q.baseline and d.differences=q.differences and ${deployedArmCheckpoint}=q.baseline
        and j.status='deployed' and (not q.automatic or e.automatic_overwrite) and not exists(select from arm_deployment where environment_id=e.id and version>j.version)
        `.execute(trx);
      await sql`update drift_overwrite set consumed=true where id=${id}`.execute(
        trx,
      );
    }
  });
}
