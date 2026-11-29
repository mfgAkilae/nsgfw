import { sql, type Kysely } from "kysely";
import { lockAccess, sessionGrants, type AccessActor } from "./access.js";
import { auditTransaction } from "./audit-log.js";
import { recoveryStatus } from "./instance-recovery.js";
import { publicationLock } from "./deployment-plan.js";
import {
  canReadDeployment,
  deploymentRetryState,
  retrySelection,
} from "./deployment-views.js";
import type { Database } from "./index.js";
type Db = Kysely<Database>;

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
    const key = { environmentId: env, version };
    if (!(await canReadDeployment(trx, tenant, grants, key))) return 404;
    const state = await deploymentRetryState(trx, tenant, grants, key);
    if (!state) return 404;
    const result = retrySelection(state, writeId);
    if (!result.authorized) return 403;
    if ((await recoveryStatus(trx)).mode !== "normal") return 409;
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
      ticket: state.ticket,
      setId: state.setId,
      scopes: result.selected.length
        ? result.selected.flatMap((w) => w.scopes)
        : ["environment:" + env],
    });
    return 202;
  });
}
