import { sql, type Kysely, type Transaction } from "kysely";
import type { Flow } from "@nsgfw/engine";
import { hasRole } from "@nsgfw/model/access";
import type { Database } from "./index.js";
import type { AccessActor } from "./access.js";
import { zoneScopes, type AuditEvent } from "./audit-log.js";
import {
  participant,
  administers,
  managementScopes,
  reviewedChangeSet,
} from "./change-sets.js";
import {
  scopedRead,
  withCoverage,
  type CoverageAccess,
} from "./coverage-access.js";
import {
  blockingEffect,
  findingKey,
  precheckWaivers,
  waiverId,
  type PrecheckWaiver,
} from "./emergency.js";
import { recoveryStatus } from "./instance-recovery.js";
import {
  draftPolicyCheck,
  type CheckPlannedPolicies,
} from "./policy-preview.js";

type Db = Kysely<Database>;
type Admin = AccessActor & { name: string };
type Affected = Awaited<ReturnType<typeof managementScopes>>;

function scopedWaiver(waiver: PrecheckWaiver, access: CoverageAccess) {
  return access.instance
    ? waiver
    : {
        ...waiver,
        finding: {
          resourceId: waiver.finding.resourceId,
          effect: waiver.finding.effect,
        },
      };
}

/** The participants of a Change set read its waivers. Approvers and admins who
 * see it in the Review read the waivers on the resources they can read. Scoped
 * readers see the resource and the decision, the Azure details only with
 * instance read. */
export function readPrecheckWaivers(
  db: Db,
  tenant: string,
  actor: AccessActor,
  setId: string,
) {
  return scopedRead(db, tenant, actor, "editor", async (trx, access) => {
    const own = (
      await sql`select from change_set s where s.id=${setId} and not s.discarded and ${participant({ tenant, id: actor.id })}`.execute(
        trx,
      )
    ).rows.length;
    const reviewed = own
      ? undefined
      : await reviewedChangeSet(trx, tenant, setId, access.grants);
    if (!own && !reviewed) return;
    const readable = new Set(
      (reviewed?.affected ?? []).flatMap((r) =>
        r.zone && access.canReadZone(r.zone)
          ? [r.zone.managedNsgId.toLowerCase(), r.zone.subnetId.toLowerCase()]
          : [],
      ),
    );
    return (await precheckWaivers(trx, setId))
      .filter(
        (waiver) =>
          own ||
          access.instance ||
          readable.has(waiver.resourceId.toLowerCase()),
      )
      .map((waiver) => scopedWaiver(waiver, access));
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
  const own = (
    await sql<{ revision: number }>`select s.revision from change_set s
      where s.id=${setId} and not s.discarded and ${participant({ tenant, id: actor.id })} for update of s`.execute(
      trx,
    )
  ).rows[0];
  const reviewed = own
    ? undefined
    : await reviewedChangeSet(trx, tenant, setId, grants, true);
  const revision = own?.revision ?? reviewed?.revision;
  if (revision === undefined) return { refused: { status: 404 } } as const;
  const committed =
    await sql`select from version_commit where set_id=${setId}`.execute(trx);
  if (committed.rows.length)
    return { refused: { status: 409, body: { reason: "committed" } } } as const;
  const affected =
    reviewed?.affected ??
    (await managementScopes(trx, tenant, setId, revision));
  if (!administers(grants, affected))
    return {
      refused: { status: 403, body: { reason: "adminRequired" } },
    } as const;
  return { revision, affected };
}

function waivable(db: Db, tenant: string, actor: Admin, setId: string) {
  return withCoverage(
    { db, tenant, actor, currentMembership: true },
    "existing",
    async (trx, access) => {
      if (!hasRole(access.grants, "editor"))
        return { status: 403, body: { reason: "adminRequired" } } as const;
      const target = await lockWaivable(
        trx,
        tenant,
        actor,
        setId,
        access.grants,
      );
      return "refused" in target ? target.refused : undefined;
    },
  );
}

function waiverScopes(affected: Affected, resourceId: string) {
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
  replaced?: string,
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
      ...(replaced && { replaced }),
    }),
    scopes,
  };
}

/** Runs the policy pre-check again, so only a deny finding that Azure reports
 * now for this revision can be waived. A new waiver for the same assignment and
 * resource replaces the previous one. */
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
  const refused = await waivable(db, tenant, actor, setId);
  if (refused) return refused;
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
      const assignment = finding.assignmentId.toLowerCase(),
        resource = finding.resourceId.toLowerCase();
      const replaced = (
        await sql<{
          key: string;
        }>`delete from precheck_waiver where set_id=${setId} and assignment_id=${assignment} and resource_id=${resource}
          returning finding_key as key`.execute(trx)
      ).rows[0];
      const [row] = (
        await sql<{ grantedAt: Date }>`
        insert into precheck_waiver(set_id,assignment_id,resource_id,finding_key,finding,reason,granted_by,granted_by_name)
        values(${setId},${assignment},${resource},${key},${JSON.stringify(finding)}::jsonb,${reason.trim()},${actor.id},${actor.name})
        returning granted_at as "grantedAt"`.execute(trx)
      ).rows;
      if (!row) throw new Error("The waiver was not stored.");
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
          replaced?.key,
        ),
      );
      return {
        status: 201,
        body: {
          id: waiverId(finding),
          key,
          resourceId: finding.resourceId,
          finding,
          reason: reason.trim(),
          grantedBy: actor.name,
          grantedAt: row.grantedAt.toISOString(),
          applies: true,
        },
      } as const;
    },
  );
}

/** Withdraws the waiver for one assignment and resource, named by its ID. */
export function withdrawPrecheckWaiver(
  db: Db,
  tenant: string,
  actor: Admin,
  setId: string,
  id: string,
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
      const { rows } = await sql<{
        assignment: string;
        resource: string;
        key: string;
        finding: { resourceId: string; assignmentId?: string; effect: string };
      }>`select assignment_id as assignment,resource_id as resource,finding_key as key,finding
        from precheck_waiver where set_id=${setId}`.execute(trx);
      const row = rows.find(
        (r) =>
          waiverId({ resourceId: r.resource, assignmentId: r.assignment }) ===
          id,
      );
      if (!row) return { status: 404 } as const;
      await sql`delete from precheck_waiver where set_id=${setId} and assignment_id=${row.assignment} and resource_id=${row.resource}`.execute(
        trx,
      );
      record(
        waiverEvent(
          tenant,
          actor,
          setId,
          "withdrawPolicyWaiver",
          row.finding,
          row.key,
          "Withdrew the Pre-check waiver",
          waiverScopes(target.affected, row.finding.resourceId),
        ),
      );
      return { status: 204 } as const;
    },
  );
}
