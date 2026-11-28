import type {
  ArmDeploymentView,
  ArmDeploymentWriteView,
} from "@nsgfw/model/environments";
import { sql, type Kysely } from "kysely";
import {
  hasRole,
  scopePath,
  type AccessGrant,
  type AccessRole,
} from "@nsgfw/model/access";
import { auditTransaction } from "./audit-log.js";
import {
  lockAccess,
  scopeNodes,
  sessionGrants,
  type AccessActor,
} from "./access.js";
import { publicationLock } from "./deployment-plan.js";
import type { Database } from "./index.js";

type Db = Kysely<Database>;
interface Write extends Omit<
  ArmDeploymentWriteView,
  "canRetry" | "confirmedAt"
> {
  confirmedAt: Date | null;
  scopes: string[];
}

async function detail(
  db: Db,
  tenant: string,
  env: string,
  version: number,
  grants: AccessGrant[],
  writeId?: string,
) {
  const {
    rows: [job],
  } = await sql<{
    status: ArmDeploymentView["status"];
    retryQueued: boolean;
    error: string | null;
    eligible: boolean;
    setId: string;
    ticket: string | null;
  }>`select d.status,d.error,c.set_id as "setId",c.ticket,r.version is not null as "retryQueued",
    (d.status='failed' or (d.status in ('running','waiting') and exists(select from arm_resource_write w
      where (w.environment_id,w.version)=(d.environment_id,d.version) and w.status in ('failed','uncertain') and w.error is distinct from 'Dependency failed.'))) and not exists(select from arm_deployment n where n.environment_id=d.environment_id and n.version>d.version)
    and r.version is null eligible
    from arm_deployment d join environment e on e.id=d.environment_id join version_commit c on c.number=d.version
    left join arm_deployment_retry r on (r.environment_id,r.version)=(d.environment_id,d.version)
    where e.tenant_id=${tenant} and d.environment_id=${env} and d.version=${version}`.execute(
    db,
  );
  if (!job) return;
  const { rows } = await sql<Write>`with sends as (
      select subject,count(*)::int as attempts from audit_entry where "setId"=${job.setId} and "tenantId"=${tenant}
      and action='armResourceWrite' and result='sending' group by subject
    ) select w.id,w.resource_id as "resourceId",w.kind,w.status,w.error,coalesce(s.attempts,0) attempts,
      w.confirmed_at as "confirmedAt",w.dependencies,w.scopes
      from arm_resource_write w left join sends s on s.subject=concat('V',w.version,' · ',w.kind,' ',w.resource_id)
      where w.environment_id=${env} and w.version=${version} order by w.position`.execute(
    db,
  );
  const nodes = await scopeNodes(db, tenant);
  const envPath = scopePath(nodes, "environment:" + env);
  function allowed(write: Write, role: AccessRole) {
    // Resolve the resource in the current scope tree. A retired Zone can still
    // have a managed NSG in its original VNet and Environment.
    for (const key of write.scopes) {
      const path = scopePath(
        nodes,
        key.startsWith("vnet:") ? key.toLowerCase() : key,
      );
      if (path.includes("environment:" + env) && hasRole(grants, role, path))
        return true;
    }
    return hasRole(grants, role, envPath);
  }
  const visible = rows.filter((w) => allowed(w, "viewer"));
  if (!visible.length && !hasRole(grants, "viewer", envPath)) return;
  const retryable = (w: Write) =>
    w.status === "uncertain" ||
    (w.status === "failed" && w.error !== "Dependency failed.");
  const failed = rows.filter(retryable);
  const selected =
    writeId === undefined ? failed : failed.filter((w) => w.id === writeId);
  const authorized = selected.length
    ? selected.every((w) => allowed(w, "editor"))
    : hasRole(grants, "editor", envPath);
  const eligible =
    job.eligible && (writeId === undefined || selected.length > 0);
  return {
    job,
    eligible,
    authorized,
    selected,
    view: {
      environmentId: env,
      version,
      status: job.status,
      retryQueued: job.retryQueued,
      error: hasRole(grants, "viewer", envPath)
        ? job.error
        : (visible.find(
            (w) => w.status === "failed" || w.status === "uncertain",
          )?.error ?? null),
      canRetry: job.eligible && authorized,
      writes: visible.map((w) => ({
        id: w.id,
        resourceId: w.resourceId,
        kind: w.kind,
        status: w.status,
        error: w.error,
        attempts: w.attempts,
        confirmedAt: w.confirmedAt?.toISOString() ?? null,
        dependencies: w.dependencies,
        canRetry: job.eligible && retryable(w) && allowed(w, "editor"),
      })),
    } satisfies ArmDeploymentView,
  };
}

export async function readArmDeployment(
  db: Db,
  tenant: string,
  env: string,
  version: number,
  grants: AccessGrant[],
) {
  return db
    .transaction()
    .setIsolationLevel("repeatable read")
    .execute(
      async (trx) => (await detail(trx, tenant, env, version, grants))?.view,
    );
}

export async function retryArmDeployment(
  db: Db,
  tenant: string,
  env: string,
  version: number,
  actor: AccessActor & { name: string },
  writeId?: string,
) {
  return auditTransaction(db, async (trx, record) => {
    await lockAccess(trx);
    await publicationLock.execute(trx);
    const grants = await sessionGrants(trx, tenant, actor);
    const result = await detail(trx, tenant, env, version, grants, writeId);
    if (!result) return 404;
    if (!result.authorized) return 403;
    if (!result.eligible) return 409;
    await sql`insert into arm_deployment_retry(environment_id,version,write_ids) values(${env},${version},${result.selected.map((w) => w.id)}::text[])`.execute(
      trx,
    );
    record({
      tenantId: tenant,
      actorId: actor.id,
      actor: actor.name,
      kind: "deployments",
      action: "retryArmDeployment",
      subject: "V" + String(version) + " · " + env,
      reason: writeId ? "Retry " + writeId : "Retry failed writes",
      result: "queued",
      ticket: result.job.ticket,
      setId: result.job.setId,
      scopes: result.selected.length
        ? result.selected.flatMap((w) => w.scopes)
        : ["environment:" + env],
    });
    return 202;
  });
}
