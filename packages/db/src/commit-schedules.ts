import { sql, type Kysely } from "kysely";
import { hasRole } from "@nsgfw/model/access";
import type { Database } from "./index.js";
import {
  lockAccess,
  sessionGrants,
  type AccessActor,
  type ScheduledActor,
} from "./access.js";
import { auditTransaction, changeSetScopes } from "./audit-log.js";
import { lockSelection, participant } from "./change-sets.js";
import { recoveryStatus } from "./instance-recovery.js";
import type { CommitRequest } from "./versions.js";
import type { DraftPreview, PreviewSummary } from "@nsgfw/engine";

type Db = Kysely<Database>;
export interface ScheduleTime {
  at: string;
  previousId?: string;
}
export function scheduledDraft(
  db: Db,
  tenant: string,
  actor: ScheduledActor,
  setId: string,
  lock = false,
) {
  return sql<{
    setId: string;
    base: number;
    revision: number;
    token: string;
    conflicts: number;
    summary: PreviewSummary | null;
    result: DraftPreview | null;
  }>`select s.id as "setId", s.base_version as base,s.revision,q.id::text as token,p.summary,p.result,
      (select count(*)::integer from rebase_conflict where set_id=s.id and resolved_revision is null) as conflicts
    from scheduled_commit q join change_set s on s.id=q.set_id left join change_set_preview p on (p.set_id,p.revision)=(s.id,s.revision)
    where q.id=${actor.scheduleId} and q.set_id=${setId} and q.actor_id=${actor.id} and q.due_at<=clock_timestamp()
      and not s.discarded and ${participant({ tenant, id: actor.id })}
      ${lock ? sql`for no key update of s,q` : sql``}`
    .execute(db)
    .then((r) => r.rows[0]);
}

export async function saveSchedule(
  db: Db,
  actor: AccessActor & { name: string },
  request: CommitRequest,
  time: ScheduleTime | { afterRetranslation: true },
) {
  const waiting = "afterRetranslation" in time;
  const at = waiting ? sql`clock_timestamp()` : sql`${time.at}::timestamptz`;
  const previousId = waiting ? null : (time.previousId ?? null);
  const params = {
    description: request.description.trim(),
    ticket: request.ticket?.trim() ?? "",
    handover: request.handoverConfirmationId ?? null,
    confirmation: JSON.stringify(request.toolPathConfirmation ?? null),
    terraform: request.terraformConfirmations?.length
      ? JSON.stringify(request.terraformConfirmations)
      : null,
  };
  const changed =
    await sql`insert into scheduled_commit as q(set_id,due_at,actor_id,actor_name,actor_kind,description,ticket,handover_id,path_confirmation,terraform_confirmations,after_retranslation)
    select ${request.setId},${at},${actor.id},${actor.name},${"kind" in actor ? actor.kind : "user"},${params.description},${params.ticket},${params.handover}::uuid,${params.confirmation}::jsonb,${params.terraform}::jsonb,${waiting}
    where (${waiting} or ${at}>clock_timestamp()) and (${previousId}::uuid is null or exists(select from scheduled_commit where id=${previousId} and set_id=${request.setId}))
    on conflict(set_id) do update set id=gen_random_uuid(), due_at=excluded.due_at, actor_id=excluded.actor_id,actor_name=excluded.actor_name,actor_kind=excluded.actor_kind,
      description=excluded.description,ticket=excluded.ticket,handover_id=excluded.handover_id,path_confirmation=excluded.path_confirmation,
      terraform_confirmations=excluded.terraform_confirmations,after_retranslation=excluded.after_retranslation where q.id=${previousId}::uuid returning id`.execute(
      db,
    );
  if (changed.rows.length) return "changed";
  // A retry after a lost response must not replace a moved schedule.
  const same =
    (
      await sql`select from scheduled_commit where set_id=${request.setId} and actor_id=${actor.id} and after_retranslation=${waiting} and (${waiting} or due_at=${at})
    and (description,ticket,handover_id,path_confirmation,terraform_confirmations) is not distinct from
      (${params.description}::text,${params.ticket}::text,${params.handover}::uuid,${params.confirmation}::jsonb,${params.terraform}::jsonb)`.execute(
        db,
      )
    ).rows.length > 0;
  return same ? "same" : "stale";
}

export function cancelSchedule(
  db: Db,
  tenant: string,
  actor: AccessActor & { name: string },
  setId: string,
  id: string,
) {
  return auditTransaction(db, async (trx, record) => {
    if ((await recoveryStatus(trx, "share")).mode !== "normal") return 409;
    await lockAccess(trx);
    if (!hasRole(await sessionGrants(trx, tenant, actor, true), "editor"))
      return 403;
    const sets = await lockSelection(
      trx,
      { tenant, id: actor.id },
      { target: setId },
    );
    if (!sets.some((s) => s.id === setId)) return 403;
    const removed =
      await sql`delete from scheduled_commit where set_id=${setId} and id=${id} returning id`.execute(
        trx,
      );
    if (!removed.rows.length) {
      const replacement =
        await sql`select from scheduled_commit where set_id=${setId}`.execute(
          trx,
        );
      return replacement.rows.length ? 409 : 204;
    }
    // A delayed retry of the original create must not resurrect a cancelled schedule.
    await trx
      .updateTable("current_change_set")
      .set({ token: sql<string>`gen_random_uuid()` })
      .where("set_id", "=", setId)
      .execute();
    record({
      tenantId: tenant,
      actorId: actor.id,
      actor: actor.name,
      kind: "commits",
      action: "cancelScheduledCommit",
      setId,
      subject: setId,
      reason: "cancel",
      result: "success",
      scopes: await changeSetScopes(trx, setId),
    });
    return 204;
  });
}
export function scheduleNotices(db: Db, tenant: string, actor: string) {
  return sql<{
    setId: string;
    reason: string;
    at: string;
    detail: string | null;
  }>`select n.set_id as "setId",n.reason,n.detail,n.occurred_at::text as at
    from scheduled_commit_notice n join change_set s on s.id=n.set_id
    where s.tenant_id=${tenant} and n.recipient=${actor} order by n.occurred_at desc,n.schedule_id`
    .execute(db)
    .then((r) => r.rows);
}

export async function failSchedule(
  db: Db,
  tenant: string,
  actor: ScheduledActor,
  setId: string,
  owner: string,
  reason: string,
  record: (event: import("./audit-log.js").AuditEvent) => void,
  /** Names what the reason refers to, such as the Terraform root modules. */
  detail?: string,
) {
  const removed =
    await sql`delete from scheduled_commit where set_id=${setId} and id=${actor.scheduleId} returning id`.execute(
      db,
    );
  if (!removed.rows.length) return;
  for (const recipient of new Set([actor.id, owner]))
    await sql`insert into scheduled_commit_notice(schedule_id,recipient,set_id,reason,detail) values(${actor.scheduleId},${recipient},${setId},${reason},${detail ?? null})`.execute(
      db,
    );
  record({
    tenantId: tenant,
    actorId: actor.id,
    actor: actor.name,
    kind: "commits",
    action: "scheduledCommitFailed",
    setId,
    subject: setId,
    reason,
    result: "failed",
    scopes: await changeSetScopes(db, setId),
  });
}

export async function runDueSchedules(
  db: Db,
  tenant: string,
  publish: (
    actor: ScheduledActor,
    request: CommitRequest,
  ) => Promise<{
    status: number;
    body: { reason?: string; number?: number; detail?: string };
  }>,
) {
  if ((await recoveryStatus(db)).mode !== "normal") return;
  const due = await sql<{
    id: string;
    setId: string;
    revision: number;
    base: number;
    actor: string;
    name: string;
    kind: ScheduledActor["kind"];
    description: string;
    ticket: string;
    handover: string | null;
    confirmation: CommitRequest["toolPathConfirmation"] | null;
    terraform: CommitRequest["terraformConfirmations"] | null;
  }>`select q.id,s.id as "setId",s.revision,s.base_version as base,q.actor_id as actor,q.actor_name as name,q.actor_kind as kind,
      q.description,q.ticket,q.handover_id as handover,q.path_confirmation as confirmation,q.terraform_confirmations as terraform
      from scheduled_commit q join change_set s on s.id=q.set_id where s.tenant_id=${tenant} and q.due_at<=clock_timestamp() order by q.due_at,q.id`.execute(
    db,
  );
  for (const row of due.rows) {
    // Two worker generations can overlap across lease expiry or a restart. The
    // advisory lock releases on disconnect and never holds up a move or cancel.
    await db.transaction().execute(async (guard) => {
      const locked = await sql<{
        owned: boolean;
      }>`select pg_try_advisory_xact_lock(hashtextextended(${row.id}::text,106)) as owned`.execute(
        guard,
      );
      if (!locked.rows[0]?.owned) return;
      const actor = {
        scheduleId: row.id,
        id: row.actor,
        name: row.name,
        kind: row.kind,
      };
      const result = await publish(actor, {
        setId: row.setId,
        revision: row.revision,
        token: JSON.stringify([row.id, row.base]),
        description: row.description,
        ticket: row.ticket,
        ...(row.handover && { handoverConfirmationId: row.handover }),
        ...(row.confirmation && { toolPathConfirmation: row.confirmation }),
        ...(row.terraform && { terraformConfirmations: row.terraform }),
      });
      if (
        result.status < 400 ||
        result.status === 503 ||
        result.body.reason === "recoveryGateClosed"
      )
        return;
      await auditTransaction(db, async (trx, record) => {
        if ((await recoveryStatus(trx, "share")).mode !== "normal") return;
        const set = (
          await sql<{
            owner: string;
          }>`select owner_id as owner from change_set where id=${row.setId} and revision=${row.revision} for no key update`.execute(
            trx,
          )
        ).rows[0];
        if (!set) return;
        await failSchedule(
          trx,
          tenant,
          actor,
          row.setId,
          set.owner,
          result.body.reason ?? "validation",
          record,
          result.body.reason === "terraformConfirmationChanged" ||
            result.body.reason === "terraformConfirmationForbidden"
            ? result.body.detail
            : undefined,
        );
      });
    });
  }
}
