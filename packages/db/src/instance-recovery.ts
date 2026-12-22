import { setTimeout as delay } from "node:timers/promises";
import { sql, type Kysely, type Transaction } from "kysely";
import { activePrincipal, type AccessActor } from "./access.js";
import { auditTransaction, type AuditEvent } from "./audit-log.js";
import type { Database } from "./index.js";

type Db = Kysely<Database>;
interface RecoveryRow {
  checked_at: Date | null;
  check_pending: boolean;
  since: Date | null;
  reason: string | null;
  identity_pending: boolean;
  object_id: string | null;
  client_id: string | null;
  pending_marker: string | null;
  azure_version: number | null;
  acknowledged_version: number | null;
  version_floor: string;
}

async function state(db: Db, lock: "update" | "share" | "none") {
  const row = (
    await sql<
      RecoveryRow & { stale: boolean }
    >`select checked_at,check_pending,since,reason,identity_pending,object_id,client_id,pending_marker,azure_version,acknowledged_version,version_floor,checked_at is null or checked_at<=clock_timestamp()-interval '24 hours' as stale
    from instance_recovery ${sql.raw(lock === "none" ? "" : "for " + lock)}`.execute(
      db,
    )
  ).rows[0];
  if (!row) throw Error("Missing Instance recovery state");
  return row;
}
export async function recoveryStatus(db: Db, lock: "none" | "share" = "none") {
  const s = await state(db, lock);
  return {
    mode: s.since
      ? ("recovery" as const)
      : s.check_pending || s.stale
        ? ("checking" as const)
        : ("normal" as const),
    checkComplete: !s.check_pending && !s.stale,
    identityDecisionRequired: s.identity_pending,
    since: s.since?.toISOString() ?? null,
    reason: s.reason,
    checkedAt: s.checked_at?.toISOString() ?? null,
  };
}
export async function recoveryWorkspace(db: Db, tenant: string) {
  const identity =
    (
      await sql<{
        recordedObject: string | null;
        recordedClient: string | null;
        objectId: string | null;
        clientId: string | null;
      }>`select object_id as "recordedObject",client_id as "recordedClient",observed_object_id as "objectId",
    observed_client_id as "clientId" from instance_recovery where identity_pending`.execute(
        db,
      )
    ).rows[0] ?? null;
  const handovers = (
    await sql<{
      id: string;
      name: string;
      previous: string;
      current: string;
      zones: string[];
      subscriptions: string[];
      previousInstances: string[];
      deploymentMode: "ARM" | "Terraform";
    }>`select e.id,e.name,e.deployment_mode as "deploymentMode",h.previous_instance as previous,h.new_instance as current,h.previous_instances as "previousInstances",
      array(select lower(split_part(resource,'/',3)) from environment_member where environment_id=e.id and resource like '/subscriptions/%') subscriptions,
      array(select z.value->>'name' from rule_base_value z where z.kind='zone' and z.end_version is null and z.value->>'environmentId'=e.id::text order by z.id) zones from recovery_handover h
    join environment e on e.id=h.environment_id where e.tenant_id=${tenant} and confirmed_at is null order by e.name,e.id`.execute(
      db,
    )
  ).rows;
  const {
    rows: [summary],
  } = await sql<{
    databaseVersion: number;
    azureVersion: number | null;
    nextVersion: string;
    lastEnd: string | null;
    lastReason: string | null;
    auditId: string | null;
    restoredHash: string | null;
  }>`select (select max(number) from rule_base_version) as "databaseVersion",r.azure_version as "azureVersion",r.version_floor as "nextVersion",
      start.id as "auditId",start."previousHash" as "restoredHash",ending.timestamp as "lastEnd",ending.reason as "lastReason"
      from instance_recovery r left join lateral (select id,"previousHash" from audit_entry where "tenantId"=${tenant} and action='startRecovery' order by id desc limit 1) start on true
      left join lateral (select timestamp,reason from audit_entry where "tenantId"=${tenant} and action='endRecovery' order by id desc limit 1) ending on true`.execute(
    db,
  );
  return { identity, handovers, summary };
}
export async function recoveryCheckDue(db: Db) {
  const {
    rows: [row],
  } = await sql<{
    due: boolean;
  }>`select check_pending or checked_at is null or checked_at <= clock_timestamp()-interval '23 hours 59 minutes' as due from instance_recovery`.execute(
    db,
  );
  if (!row) throw Error("Missing Instance recovery state");
  return row.due;
}
export class RecoveryWriteHeld extends Error {}
interface OverwriteIntent {
  kind: "overwrite";
  tenantId: string;
  actor: AccessActor;
  recoverySince?: string | undefined;
  environmentId: string;
  resourceId: string;
}
export async function withRecoveryWrite<T>(
  db: Db,
  intent: "automatic" | OverwriteIntent,
  send: (resourceId: string | undefined, trx: Db) => Promise<T>,
  automaticEnvironment?: string,
) {
  return db.transaction().execute(async (trx) => {
    // Hold a separate dispatch lock so closing admission never waits behind Azure.
    await sql`select pg_advisory_xact_lock_shared(1314080582,95)`.execute(trx);
    const s = await state(trx, "none");
    if (
      s.check_pending ||
      s.stale ||
      s.identity_pending ||
      (s.since && intent === "automatic")
    )
      throw new RecoveryWriteHeld("Recovery gate closed");
    const environment =
      intent === "automatic" ? automaticEnvironment : intent.environmentId;
    const pending =
      await sql`select 1 from recovery_handover where confirmed_at is null
      and (${environment ?? null}::uuid is null or environment_id=${environment ?? null}::uuid) limit 1`.execute(
        trx,
      );
    if (pending.rows.length)
      throw new RecoveryWriteHeld("Environment requires Handover");
    if (
      intent !== "automatic" &&
      intent.recoverySince !== undefined &&
      intent.recoverySince !== s.since?.toISOString()
    )
      throw new RecoveryWriteHeld("Recovery selection expired");
    if (intent !== "automatic" && s.since) {
      const { rows } =
        await sql`select 1 from (${activePrincipal(intent.tenantId, intent.actor)}) principal
        where principal.instance_admin and exists(select from environment e where e.tenant_id=${intent.tenantId}
          and e.deployment_mode='ARM' and e.id=${intent.environmentId} and (
            exists(select from deployed_state d where d.environment_id=e.id and lower(d.resource_id)=lower(${intent.resourceId}))
            or exists(select from deployed_member d where d.environment_id=e.id and lower(d.resource_id)=lower(${intent.resourceId}))
            or exists(select from resource_drift d where d.environment_id=e.id and d.kind='nic' and d.resource_id=lower(${intent.resourceId}))))`.execute(
          trx,
        );
      if (!rows.length)
        throw new RecoveryWriteHeld(
          "Recovery Overwrite requires InstanceAdmin and a deployed ARM resource",
        );
    }
    return send(intent === "automatic" ? undefined : intent.resourceId, trx);
  });
}
export async function drainRecoveryWrites(db: Db) {
  for (;;) {
    const {
      rows: [gate],
    } = await sql<{
      drained: boolean;
    }>`select pg_try_advisory_xact_lock(1314080582,95) as drained`.execute(db);
    if (gate?.drained) return;
    await delay(50);
  }
}
export async function nextVersionNumber(db: Db, head: number) {
  const s = await state(db, "none");
  return Math.max(head + 1, Number(s.version_floor));
}
type Actor = Pick<AuditEvent, "tenantId" | "actorId" | "actor">;
async function enter(
  trx: Transaction<Database>,
  record: (event: AuditEvent) => void,
  actor: Actor,
  reason: string,
  highest: number | null,
) {
  await sql`update instance_recovery set since=clock_timestamp(),reason=${reason},
    version_floor=greatest((select max(number) from rule_base_version),${highest}::int,version_floor-1)+10001`.execute(
    trx,
  );
  await trx.deleteFrom("auth_session").execute();
  record({
    ...actor,
    kind: "recovery",
    action: "startRecovery",
    reason,
    subject: "Instance",
    result: "Highest observed Azure Version: " + String(highest ?? "unknown"),
    scopes: ["instance"],
  });
}
export interface RecoveryIntent {
  recoveryReason: string;
  requestedAuthTime?: number;
  endSince?: string;
  handover?: { environmentId: string; instanceId: string };
  identityChoice?: {
    action: "move" | "copy";
    since: string;
    objectId: string;
    clientId: string;
  };
}
export async function applyManualRecovery(
  trx: Transaction<Database>,
  record: (event: AuditEvent) => void,
  tenant: string,
  sessionHash: string,
  intent: RecoveryIntent,
) {
  const s = await state(trx, "update");
  const admin = await trx
    .selectFrom("auth_session")
    .select([
      "object_id",
      "display_name",
      sql<boolean>`auth_time between greatest(statement_timestamp()-interval '15 minutes',to_timestamp(${intent.requestedAuthTime ?? null}::double precision)) and statement_timestamp()`.as(
        "fresh",
      ),
    ])
    .where("session_hash", "=", sessionHash)
    .where("tenant_id", "=", tenant)
    .where("instance_admin", "=", true)
    .where(sql<boolean>`least(expires_at,idle_until)>statement_timestamp()`)
    .forUpdate()
    .executeTakeFirst();
  if (!admin) return { status: 403 } as const;
  if (!admin.fresh) return { status: 428, intent } as const;
  if (intent.handover) {
    if (s.check_pending || s.stale || s.identity_pending)
      return { status: 409 } as const;
    const h = intent.handover;
    // In an ARM Environment the approval lets applyHandover rewrite the tags
    // before the Handover is confirmed. In a Terraform Environment the tool
    // writes no tag: the approval confirms, and the next pull request of each
    // root module carries the new Instance ID (ADR 0019).
    await sql`select set_config('nsgfw.terraform_handover','060',true)`.execute(
      trx,
    );
    const changed = await sql<{
      terraform: boolean;
    }>`update recovery_handover h set approved_actor=${admin.object_id}::uuid,approved_by=${admin.display_name},
        confirmed_at=case when e.deployment_mode='Terraform' then clock_timestamp() end
      from environment e,nsgfw_instance i where e.id=h.environment_id and e.tenant_id=${tenant} and e.id=${h.environmentId}
      and (e.deployment_mode='ARM' or e.inventory='verified')
      and i.id=h.new_instance and i.id=${h.instanceId} and h.confirmed_at is null returning e.deployment_mode='Terraform' terraform`.execute(
      trx,
    );
    const [approved] = changed.rows;
    if (!approved) return { status: 409 } as const;
    const event = {
      tenantId: tenant,
      actorId: admin.object_id,
      actor: admin.display_name,
      kind: "settings",
      subject: h.environmentId,
      result: h.instanceId,
      scopes: ["environment:" + h.environmentId],
    };
    record({
      ...event,
      action: "approveHandover",
      reason: intent.recoveryReason,
    });
    if (approved.terraform)
      record({
        ...event,
        action: "completeHandover",
        reason: "Environment ownership confirmed",
      });
    return { status: 204 } as const;
  }
  if (intent.identityChoice) {
    const choice = intent.identityChoice;
    if (
      s.since?.toISOString() !== choice.since ||
      !s.identity_pending ||
      s.check_pending ||
      s.stale
    )
      return { status: 409 } as const;
    const changed =
      await sql`update instance_recovery set identity_pending=false,
      object_id=observed_object_id,client_id=observed_client_id
      where observed_object_id=${choice.objectId}::uuid and observed_client_id=${choice.clientId}::uuid returning object_id`.execute(
        trx,
      );
    if (!changed.rows.length) return { status: 409 } as const;
    if (choice.action === "copy") {
      const {
        rows: [previous],
      } = await sql<{
        id: string;
      }>`select id from nsgfw_instance for update`.execute(trx);
      const {
        rows: [next],
      } = await sql<{
        id: string;
      }>`update nsgfw_instance set id=gen_random_uuid() returning id`.execute(
        trx,
      );
      if (!previous || !next) throw Error("Missing Instance ID");
      await sql`insert into recovery_handover(environment_id, previous_instance,previous_instances,new_instance,copied_through)
        select id,${previous.id}::uuid,array[${previous.id}::uuid],${next.id}::uuid,(select max(number) from rule_base_version) from environment where tenant_id=${tenant}
        on conflict(environment_id) do update set previous_instance=case when recovery_handover.confirmed_at is null then recovery_handover.previous_instance else excluded.previous_instance end,
        previous_instances=case when recovery_handover.confirmed_at is null then recovery_handover.previous_instances || excluded.previous_instances else excluded.previous_instances end,
        new_instance=excluded.new_instance,copied_through=excluded.copied_through,approved_actor=null,approved_by=null,confirmed_at=null`.execute(
        trx,
      );
    }
    record({
      tenantId: tenant,
      actorId: admin.object_id,
      actor: admin.display_name,
      kind: "settings",
      action: choice.action,
      subject: "Instance",
      reason: intent.recoveryReason,
      result: choice.objectId + " / " + choice.clientId,
      scopes: ["instance"],
    });
    return { status: 204 } as const;
  }
  if (intent.endSince !== undefined) {
    if (
      s.since?.toISOString() !== intent.endSince ||
      s.check_pending ||
      s.stale ||
      s.identity_pending
    )
      return { status: 409 } as const;
    await sql`update instance_recovery set since=null,reason=null,acknowledged_version=azure_version`.execute(
      trx,
    );
    record({
      tenantId: tenant,
      actorId: admin.object_id,
      actor: admin.display_name,
      kind: "settings",
      action: "endRecovery",
      reason: intent.recoveryReason,
      subject: "Instance",
      result: "Recovery ended",
      scopes: ["instance"],
    });
    return { status: 204 } as const;
  }
  if (s.since) return { status: 204 } as const;
  await enter(
    trx,
    record,
    { tenantId: tenant, actorId: admin.object_id, actor: admin.display_name },
    intent.recoveryReason,
    s.azure_version,
  );
  return { status: 204 } as const;
}
export async function startRecovery(
  db: Db,
  tenant: string,
  sessionHash: string,
  reason: string,
) {
  const result = await auditTransaction(db, (trx, record) =>
    applyManualRecovery(trx, record, tenant, sessionHash, {
      recoveryReason: reason,
    }),
  );
  if (result.status === 204) await drainRecoveryWrites(db);
  return result;
}

export interface RecoveryProbe {
  tenantId: string;
  clientId: string;
  marker?: string | undefined;
  observe: (
    instanceId: string,
    subscriptions: string[],
  ) => Promise<{ objectId: string; highest: number }>;
}
export async function checkRecovery(db: Db, probe: RecoveryProbe) {
  // Keep the pending flag committed across provider failures, process death and other replicas.
  // Serialize observations on a session lock, independent of the transaction fencing dispatch.
  return db.connection().execute(async (conn) => {
    while (
      !(
        await sql<{
          held: boolean;
        }>`select pg_try_advisory_lock(1314080582,94) as held`.execute(conn)
      ).rows[0]?.held
    )
      await delay(100);
    try {
      await sql`update instance_recovery set check_pending=true,pending_marker=case when ${probe.marker ?? null}::text is not null and not (${probe.marker ?? null}::text=any(handled_markers)) then ${probe.marker ?? null} else pending_marker end`.execute(
        conn,
      );
      await drainRecoveryWrites(conn);
      const { id } = await conn
        .selectFrom("nsgfw_instance")
        .select("id")
        .executeTakeFirstOrThrow();
      const scopes = await sql<{
        id: string;
      }>`select lower(split_part(resource,'/',3)) as id from environment_member where resource like '/subscriptions/%'
        union select lower(jsonb_array_elements_text(scope->'subscriptionIds')) from environment where scope->>'kind'='subscriptions'`.execute(
        conn,
      );
      const { objectId, highest } = await probe.observe(
        id,
        scopes.rows.map((s) => s.id),
      );
      if (!Number.isSafeInteger(highest) || highest < 0 || highest > 2147483647)
        throw new Error("Invalid recovery Version.");
      await auditTransaction(conn, async (trx, record) => {
        const s = await state(trx, "update");
        const head = await trx
          .selectFrom("rule_base_version")
          .select("number")
          .orderBy("number", "desc")
          .limit(1)
          .executeTakeFirstOrThrow();
        const reason = s.pending_marker
          ? "Database restore: " + s.pending_marker
          : s.object_id &&
              (s.object_id !== objectId || s.client_id !== probe.clientId)
            ? "Tool identity changed"
            : highest > Math.max(head.number, s.acknowledged_version ?? 0)
              ? "Azure has a newer Version (" + String(highest) + ")"
              : null;
        // A backup can itself contain an active Recovery and valid admin sessions.
        if (reason && (s.pending_marker || !s.since))
          await enter(
            trx,
            record,
            {
              tenantId: probe.tenantId,
              actorId: objectId,
              actor: "Recovery check",
            },
            reason,
            highest,
          );
        await sql`update instance_recovery set checked_at=clock_timestamp(),check_pending=false,object_id=coalesce(object_id,${objectId}::uuid),
          identity_pending=identity_pending or (object_id is not null and (object_id<>${objectId}::uuid or client_id<>${probe.clientId}::uuid)),observed_object_id=${objectId}::uuid,observed_client_id=${probe.clientId}::uuid,
          client_id=coalesce(client_id,${probe.clientId}::uuid),pending_marker=null, handled_markers=case when pending_marker is null then handled_markers else array_append(handled_markers,pending_marker) end,azure_version=${highest},
          version_floor=case when since is null then version_floor else greatest(version_floor,${highest}::bigint+10001) end`.execute(
          trx,
        );
      });
    } finally {
      await sql`select pg_advisory_unlock(1314080582,94)`.execute(conn);
    }
  });
}

/** Resources of Terraform Environments that can still carry the marker of a
 * previous Instance after a Handover, by lower-case resource ID: the current
 * marker of their checkpoint and the previous ones. */
export async function pendingHandoverMarkers(db: Db, tenant: string) {
  // ARM-only installations never read the Handover's resources here.
  const terraform =
    await sql`select from environment where tenant_id=${tenant} and deployment_mode='Terraform' limit 1`.execute(
      db,
    );
  if (!terraform.rows.length)
    return new Map<string, { current: string; previous: string[] }>();
  const { rows } = await sql<{
    id: string;
    current: string;
    previous: string[];
  }>`select r.resource_id id,d.marker "current",array_agg(r.previous_instance::text) previous
    from recovery_handover_resource r join environment e on e.id=r.environment_id
    join (select environment_id,resource_id,arm_state#>>'{tags,nsgfw-managed-by}' marker from deployed_state
      union all select environment_id,resource_id,arm_state#>>'{tags,nsgfw-managed-by}' from deployed_member) d
      on d.environment_id=r.environment_id and lower(d.resource_id)=r.resource_id
    where e.tenant_id=${tenant} and e.deployment_mode='Terraform' and r.verified_at is null and d.marker is not null
    group by r.resource_id,d.marker`.execute(db);
  return new Map(rows.map(({ id, ...marker }) => [id, marker]));
}
export type HandoverMarkers = Awaited<
  ReturnType<typeof pendingHandoverMarkers>
>;

/** Azure showed the current marker on these resources of a Terraform
 * Environment, so a previous one is Drift from now on. */
export async function verifyHandoverMarkers(
  db: Db,
  environment: string,
  resources: readonly string[],
) {
  await sql`update recovery_handover_resource set verified_at=clock_timestamp()
    where environment_id=${environment} and resource_id=any(${resources.map((id) => id.toLowerCase())}::text[]) and verified_at is null`.execute(
    db,
  );
}

export async function toolWriterObjectId(db: Db) {
  return (
    await sql<{ id: string | null }>`
    select coalesce(observed_object_id,object_id) as id from instance_recovery
  `.execute(db)
  ).rows[0]?.id;
}
