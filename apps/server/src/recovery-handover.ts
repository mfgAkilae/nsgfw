import { sql } from "kysely";
import {
  auditTransaction,
  pendingHandoverMarkers,
  type HandoverMarkers,
  type openDatabase,
} from "@nsgfw/db";
import type { deploymentArm } from "@nsgfw/azure";

/** The resource with the current marker in place of a previous one that the
 * next pull request replaces. Every other marker stays as Azure shows it. */
export function withCurrentMarker<T extends { tags?: unknown }>(
  markers: HandoverMarkers,
  id: string,
  resource: T,
): T {
  const marker = markers.get(id.toLowerCase());
  if (!marker || !resource.tags || typeof resource.tags !== "object")
    return resource;
  return {
    ...resource,
    tags: Object.fromEntries(
      Object.entries(resource.tags).map(([name, value]: [string, unknown]) => [
        name,
        name.toLowerCase() === "nsgfw-managed-by" &&
        typeof value === "string" &&
        marker.previous.includes(value)
          ? marker.current
          : value,
      ]),
    ),
  };
}

/** The ARM reads of Drift and pre-checks: between the Handover of a Terraform
 * Environment and the apply that writes the new Instance ID, the old marker
 * is no Drift (ADR 0019). */
export async function handoverReader<
  T extends Pick<ReturnType<typeof deploymentArm>, "get">,
>(db: ReturnType<typeof openDatabase>, tenant: string, arm: T): Promise<T> {
  const markers = await pendingHandoverMarkers(db, tenant);
  if (!markers.size) return arm;
  return {
    ...arm,
    async get(id: string) {
      const live = await arm.get(id);
      return live && withCurrentMarker(markers, id, live);
    },
  };
}

export async function applyHandover(
  db: ReturnType<typeof openDatabase>,
  tenant: string,
  environmentId: string,
  instanceId: string,
  observe: (subscriptions: string[]) => Promise<Record<string, unknown>[]>,
  arm: Pick<ReturnType<typeof deploymentArm>, "handover">,
) {
  // The approval already confirmed the Handover of a Terraform Environment.
  const released =
    await sql`select from recovery_handover h join environment e on e.id=h.environment_id
    where e.id=${environmentId} and e.tenant_id=${tenant} and e.deployment_mode='Terraform'
    and h.new_instance=${instanceId} and h.confirmed_at is not null`.execute(
      db,
    );
  if (released.rows.length) return;
  await auditTransaction(db, async (trx, record) => {
    const {
      rows: [approval],
    } = await sql<{
      previous: string[];
      current: string;
      actor: string;
      name: string;
      since: Date | null;
    }>`select h.previous_instances previous,h.new_instance current,h.approved_actor actor,h.approved_by name,r.since
      from recovery_handover h join environment e on e.id=h.environment_id cross join instance_recovery r cross join nsgfw_instance i
      where h.environment_id=${environmentId} and e.tenant_id=${tenant} and e.inventory='verified' and e.deployment_mode='ARM' and not r.check_pending and not r.identity_pending
      and r.checked_at>now()-interval '24 hours' and h.approved_actor is not null and h.confirmed_at is null and h.new_instance=i.id and i.id=${instanceId}
      for update of h for share of e`.execute(trx);
    if (!approval) throw Error("Handover requires approval");
    const members = await trx
      .selectFrom("environment_member")
      .select("resource")
      .where("environment_id", "=", environmentId)
      .execute();
    const subscriptions = members
      .map((m) => m.resource)
      .filter((id) => id.startsWith("/subscriptions/"))
      .map((id) => id.slice("/subscriptions/".length));
    const resources = await observe(subscriptions);
    const targets = resources.flatMap((row) => {
      const owner: unknown = Object.entries(row.tags ?? {}).find(
        ([k]) => k.toLowerCase() === "nsgfw-managed-by",
      )?.[1];
      if (typeof owner !== "string" || !approval.previous.includes(owner))
        return [];
      const id = String(row.id).toLowerCase();
      if (!subscriptions.includes(id.split("/")[2] ?? ""))
        throw Error("Handover outside Environment");
      return [{ id, owner }];
    });
    const actor = {
      tenantId: tenant,
      actorId: approval.actor,
      actor: approval.name,
      kind: "settings",
      scopes: ["environment:" + environmentId],
    };
    // Persist the exact resources before contacting ARM. A lost response or a partial run
    // must resume by checking the same targets, even when ARG already shows the new marker.
    await auditTransaction(db, async (plan, append) => {
      const inserted = await sql<{
        resource_id: string;
      }>`insert into recovery_handover_resource(environment_id,new_instance,previous_instance,resource_id)
        select ${environmentId},${instanceId},owner,id from jsonb_to_recordset(${JSON.stringify(targets)}::jsonb) as resources(id text,owner uuid)
        on conflict do nothing returning resource_id`.execute(plan);
      for (const row of inserted.rows)
        append({
          ...actor,
          action: "planHandoverMarker",
          reason: "Environment Handover approved",
          subject: row.resource_id,
          result: instanceId,
        });
    });
    const pending = await sql<{
      resource_id: string;
      previous_instance: string;
    }>`select resource_id,previous_instance from recovery_handover_resource where environment_id=${environmentId}
      and new_instance=${instanceId} and verified_at is null order by resource_id`.execute(
      trx,
    );
    for (const { resource_id: id, previous_instance } of pending.rows) {
      if (!subscriptions.includes(id.split("/")[2] ?? ""))
        throw Error("Handover outside Environment");
      await arm.handover(id, previous_instance, approval.current, (send) =>
        db.transaction().execute(async (wire) => {
          await sql`select pg_advisory_xact_lock_shared(1314080582,95)`.execute(
            wire,
          );
          const ready =
            await sql`select from instance_recovery where not check_pending and not identity_pending
            and checked_at>clock_timestamp()-interval '24 hours' and date_trunc('milliseconds',since) is not distinct from ${approval.since}::timestamptz`.execute(
              wire,
            );
          if (!ready.rows.length)
            throw Error("Recovery check prevents Handover");
          return send();
        }),
      );
      await auditTransaction(db, async (done, append) => {
        await sql`update recovery_handover_resource set verified_at=clock_timestamp() where environment_id=${environmentId} and new_instance=${instanceId} and resource_id=${id}`.execute(
          done,
        );
        append({
          ...actor,
          action: "verifyHandoverMarker",
          subject: id,
          reason: "ARM marker readback",
          result: instanceId,
        });
      });
    }
    await sql`update recovery_handover set confirmed_at=clock_timestamp() where environment_id=${environmentId}`.execute(
      trx,
    );
    record({
      tenantId: tenant,
      actorId: approval.actor,
      actor: approval.name,
      kind: "settings",
      action: "completeHandover",
      subject: environmentId,
      reason: "Environment ownership confirmed",
      result: instanceId,
      scopes: ["environment:" + environmentId],
    });
  });
}
