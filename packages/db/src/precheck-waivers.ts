import { sql, type Kysely, type Transaction } from "kysely";
import type { Flow } from "@nsgfw/engine";
import { hasRole } from "@nsgfw/model/access";
import type { Database } from "./index.js";
import type { AccessActor } from "./access.js";
import { zoneScopes, type AuditEvent } from "./audit-log.js";
import { participant, administers, managementScopes } from "./change-sets.js";
import { scopedRead, withCoverage } from "./coverage-access.js";
import { blockingEffect, findingKey, precheckWaivers } from "./emergency.js";
import { recoveryStatus } from "./instance-recovery.js";
import {
  draftPolicyCheck,
  type CheckPlannedPolicies,
} from "./policy-preview.js";

type Db = Kysely<Database>;
type Admin = AccessActor & { name: string };

/** The participants of an open Change set read its waivers. Scoped readers see
 * the resource and the decision, the Azure details only with instance read. */
export function readPrecheckWaivers(
  db: Db,
  tenant: string,
  actor: AccessActor,
  setId: string,
) {
  return scopedRead(db, tenant, actor, "editor", async (trx, access) => {
    const set = (
      await sql`select from change_set s where s.id=${setId} and not s.discarded and ${participant({ tenant, id: actor.id })}`.execute(
        trx,
      )
    ).rows[0];
    if (!set) return;
    return (await precheckWaivers(trx, setId)).map((waiver) =>
      access.instance
        ? waiver
        : {
            ...waiver,
            finding: {
              resourceId: waiver.finding.resourceId,
              effect: waiver.finding.effect,
            },
          },
    );
  });
}

async function lockWaivable(
  trx: Transaction<Database>,
  tenant: string,
  actor: Admin,
  setId: string,
  grants: Parameters<typeof administers>[0],
) {
  if ((await recoveryStatus(trx)).mode !== "normal")
    return {
      refused: { status: 409, body: { reason: "recoveryGateClosed" } },
    } as const;
  // FOR UPDATE conflicts with the key-share lock of a Version that commits this
  // set, so a waiver either precedes the Commit or sees it.
  const set = (
    await sql<{ revision: number }>`select s.revision from change_set s
      where s.id=${setId} and not s.discarded and ${participant({ tenant, id: actor.id })} for update of s`.execute(
      trx,
    )
  ).rows[0];
  if (!set) return { refused: { status: 404 } } as const;
  const committed =
    await sql`select from version_commit where set_id=${setId}`.execute(trx);
  if (committed.rows.length)
    return { refused: { status: 409, body: { reason: "committed" } } } as const;
  const affected = await managementScopes(trx, tenant, setId, set.revision);
  if (!administers(grants, affected))
    return {
      refused: { status: 403, body: { reason: "adminRequired" } },
    } as const;
  return { revision: set.revision, affected };
}

function waiverScopes(
  affected: Awaited<ReturnType<typeof managementScopes>>,
  resourceId: string,
) {
  const id = resourceId.toLowerCase();
  const zones = affected.flatMap((r) =>
    r.zone &&
    [r.zone.managedNsgId, r.zone.subnetId].some((z) => z.toLowerCase() === id)
      ? [r.zone]
      : [],
  );
  return zones.length ? zoneScopes(zones) : affected.map((r) => r.scope);
}

function waiverEvent(
  tenant: string,
  actor: Admin,
  setId: string,
  action: "waivePolicyFinding" | "withdrawPolicyWaiver",
  finding: { resourceId: string; assignmentId?: string; effect: string },
  key: string,
  reason: string,
  scopes: string[],
): AuditEvent {
  return {
    tenantId: tenant,
    actorId: actor.id,
    actor: actor.name,
    kind: "changeSets",
    action,
    setId,
    subject: setId + " · " + finding.resourceId,
    reason,
    result: JSON.stringify({
      key,
      assignmentId: finding.assignmentId,
      effect: finding.effect,
    }),
    scopes,
  };
}

/** Runs the policy pre-check again, so only a deny finding that Azure reports
 * now for this revision can be waived. */
export async function grantPrecheckWaiver(
  db: Db,
  tenant: string,
  actor: Admin,
  setId: string,
  revision: number,
  key: string,
  reason: string,
  check: CheckPlannedPolicies,
  paths?: readonly Flow[],
) {
  if (!reason.trim()) return { status: 422 } as const;
  const policy = await draftPolicyCheck(
    db,
    tenant,
    actor,
    setId,
    revision,
    check,
    paths,
  );
  if (policy.status !== 200 || !policy.evidence)
    return { status: policy.status } as const;
  const finding = policy.evidence.findings.find(
    (f) => blockingEffect(f.effect) && findingKey(f) === key,
  );
  if (!finding)
    return { status: 409, body: { reason: "findingChanged" } } as const;
  return withCoverage(
    { db, tenant, actor, currentMembership: true, lockRecovery: true },
    "existing",
    async (trx, access, record) => {
      if (!hasRole(access.grants, "editor"))
        return { status: 403, body: { reason: "adminRequired" } } as const;
      const target = await lockWaivable(
        trx,
        tenant,
        actor,
        setId,
        access.grants,
      );
      if ("refused" in target) return target.refused;
      if (target.revision !== revision)
        return { status: 409, body: { reason: "staleRevision" } } as const;
      const inserted = await sql<{ grantedAt: Date }>`
        insert into precheck_waiver(set_id,finding_key,resource_id,finding,reason,granted_by,granted_by_name)
        values(${setId},${key},${finding.resourceId},${JSON.stringify(finding)}::jsonb,${reason.trim()},${actor.id},${actor.name})
        on conflict do nothing returning granted_at as "grantedAt"`.execute(
        trx,
      );
      const row = inserted.rows[0];
      if (!row)
        return { status: 409, body: { reason: "waiverExists" } } as const;
      record(
        waiverEvent(
          tenant,
          actor,
          setId,
          "waivePolicyFinding",
          finding,
          key,
          reason.trim(),
          waiverScopes(target.affected, finding.resourceId),
        ),
      );
      return {
        status: 201,
        body: {
          key,
          resourceId: finding.resourceId,
          finding,
          reason: reason.trim(),
          grantedBy: actor.name,
          grantedAt: row.grantedAt.toISOString(),
        },
      } as const;
    },
  );
}

export function withdrawPrecheckWaiver(
  db: Db,
  tenant: string,
  actor: Admin,
  setId: string,
  key: string,
) {
  return withCoverage(
    { db, tenant, actor, currentMembership: true, lockRecovery: true },
    "existing",
    async (trx, access, record) => {
      if (!hasRole(access.grants, "editor"))
        return { status: 403, body: { reason: "adminRequired" } } as const;
      const target = await lockWaivable(
        trx,
        tenant,
        actor,
        setId,
        access.grants,
      );
      if ("refused" in target) return target.refused;
      const deleted = await sql<{
        finding: { resourceId: string; assignmentId?: string; effect: string };
      }>`delete from precheck_waiver where set_id=${setId} and finding_key=${key} returning finding`.execute(
        trx,
      );
      const row = deleted.rows[0];
      if (!row) return { status: 404 } as const;
      record(
        waiverEvent(
          tenant,
          actor,
          setId,
          "withdrawPolicyWaiver",
          row.finding,
          key,
          "Withdrew the Pre-check waiver",
          waiverScopes(target.affected, row.finding.resourceId),
        ),
      );
      return { status: 204 } as const;
    },
  );
}
