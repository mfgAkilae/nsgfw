import { sql, type Kysely } from "kysely";
import { instanceSettingsInput, type InstanceSettings } from "@nsgfw/model";
import { hasRole } from "@nsgfw/model/access";
import { lockAccess, sessionGrants, type AccessActor } from "./access.js";
import { auditTransaction } from "./audit-log.js";
import { recoveryStatus } from "./instance-recovery.js";
import type { Database } from "./index.js";

type Db = Kysely<Database>;
export type AlertChannel = NonNullable<InstanceSettings["alertChannel"]>;
export interface AlertMessage {
  id: string;
  kind:
    | "deploymentFailed"
    | "newDrift"
    | "waitingChangeSet"
    | "expiryNotice"
    | "test";
  subject: string;
  detail: string;
}
export type DeliverAlert = (
  channel: AlertChannel,
  message: AlertMessage,
) => Promise<void>;

export class AlertChannelBusy extends Error {}

/** Delivery attempts share this lock until the destination answers. A channel
 * writer waits briefly for them; the runtime statement timeout is 3 seconds. */
export async function lockAlertChannel(trx: Db) {
  await sql`set local lock_timeout='2s'`.execute(trx);
  try {
    await sql`select pg_advisory_xact_lock(1314080582, 97)`.execute(trx);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "55P03")
      throw new AlertChannelBusy();
    throw error;
  }
  await sql`set local lock_timeout to default`.execute(trx);
}

export async function deliverDueAlerts(
  db: Db,
  tenant: string,
  send: DeliverAlert,
) {
  // Each transaction leases one row until the attempt finishes. A worker exit
  // releases it immediately. A receiver may see the same ID after an ambiguous ACK.
  for (let i = 0; i < 25; i++) {
    const found = await db.transaction().execute(async (trx) => {
      // Fence Recovery like an ARM write: a Recovery check or start commits its
      // gate, then drains this lock without a statement timeout. A row lock on
      // instance_recovery would hold that commit behind the destination instead.
      // Lock order: dispatch 95 (shared), the leased row (skip locked), channel
      // 97 (shared). The channel writer takes 97, access 66 and audit 65, and
      // exclusive 95 is only ever tried, so no transaction waits in a cycle.
      await sql`select pg_advisory_xact_lock_shared(1314080582,95)`.execute(
        trx,
      );
      if ((await recoveryStatus(trx)).mode !== "normal") return false;
      const [row] = (
        await sql<AlertMessage & { channel: unknown; current: boolean }>`
        select a.id,a.kind,a.subject,a.detail,a.channel,
          (a.kind<>'waitingChangeSet' or exists(select from change_set_submission u join change_set c on c.id=u.set_id
            where u.set_id::text=a.subject and u.submitted_at=a.submitted_at and not c.discarded and not u.policy_pending
            and not exists(select from version_commit v where v.set_id=u.set_id))
          -- A stalled automatic Adopt alerts while it stays stalled; its key
          -- is the chain's automatic_since, not a Submission.
          or exists(select from inventory_poll p join change_set c on c.id=p.stalled_adopt
            where p.stalled_adopt::text=a.subject and not c.discarded
            and not exists(select from version_commit v where v.set_id=c.id))) as current
        from alert_delivery a
        where tenant_id=${tenant} and a.status in ('pending','retry') and a.due_at<=clock_timestamp()
        order by a.due_at,a.id limit 1 for update of a skip locked`.execute(trx)
      ).rows;
      if (!row) return false;
      // A channel change holds this lock exclusively until it commits. Read the
      // committed channel after it; a later change waits for this ACK or gives up.
      if (row.current)
        await sql`select pg_advisory_xact_lock_shared(1314080582, 97)`.execute(
          trx,
        );
      const currentChannel =
        row.current &&
        (
          await sql`select 1 from instance_settings where tenant_id=${tenant}
          and overrides->'alertChannel'=${JSON.stringify(row.channel)}::jsonb`.execute(
            trx,
          )
        ).rows.length > 0;
      if (!currentChannel) {
        await sql`update alert_delivery set status='cancelled' where id=${row.id}`.execute(
          trx,
        );
        return true;
      }
      let status = "sent";
      try {
        const channel = instanceSettingsInput.shape.alertChannel
          .unwrap()
          .parse(row.channel);
        await send(channel, {
          id: row.id,
          kind: row.kind,
          subject: row.subject,
          detail: row.detail,
        });
      } catch {
        // Provider errors may include credentials or an entire signed URL.
        status = "retry";
      }
      await sql`update alert_delivery set attempts=attempts+1,status=${status},
        due_at=clock_timestamp()+make_interval(secs=>least(3600,30*(1<<least(attempts,7))))
        where id=${row.id}`.execute(trx);
      return true;
    });
    if (!found) break;
  }
}

export function recentAlerts(db: Db, tenant: string, actor: AccessActor) {
  return db.transaction().execute(async (trx) => {
    await lockAccess(trx);
    if (
      !hasRole(await sessionGrants(trx, tenant, actor, true), "admin", [
        "instance",
      ])
    )
      return undefined;
    return (
      await sql<{
        id: string;
        kind: AlertMessage["kind"];
        status: string;
        attempts: number;
        createdAt: Date;
      }>`
    select id,kind,status,attempts,created_at as "createdAt" from alert_delivery
    where tenant_id=${tenant} order by created_at desc,id limit 10`.execute(trx)
    ).rows;
  });
}

export function queueTestAlert(
  db: Db,
  tenant: string,
  actor: AccessActor & { name: string },
) {
  return auditTransaction(db, async (trx, record) => {
    await lockAccess(trx);
    if (
      !hasRole(await sessionGrants(trx, tenant, actor, true), "admin", [
        "instance",
      ])
    )
      return 403;
    const receipt =
      await sql`insert into alert_delivery(tenant_id,kind,subject,detail,channel)
      select tenant_id,'test','Instance alert channel','',overrides->'alertChannel' from instance_settings
      where tenant_id=${tenant} and overrides->'alertChannel'->>'kind' in ('email','webhook') returning id`.execute(
        trx,
      );
    if (!receipt.rows.length) return 409;
    record({
      tenantId: tenant,
      actorId: actor.id,
      actor: actor.name,
      kind: "automatic",
      action: "testAlertChannel",
      subject: "Instance alert channel",
      reason: "Administrator requested a test delivery",
      result: "queued",
      scopes: ["instance"],
    });
    return 202;
  });
}
