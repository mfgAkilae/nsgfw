import { isDeepStrictEqual } from "node:util";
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
import { scopedRead, withCoverage } from "./coverage-access.js";
import {
  denyGroups,
  findingKey,
  precheckWaivers,
  readableWaiver,
  waiverId,
} from "./emergency.js";
import { recoveryStatus } from "./instance-recovery.js";
import {
  draftPolicyCheck,
  type CheckPlannedPolicies,
} from "./policy-preview.js";

type Db = Kysely<Database>;
type Admin = AccessActor & { name: string };
type Affected = Awaited<ReturnType<typeof managementScopes>>;

/** The participants, and the approvers and admins who see the Change set in the
 * Review, read the waivers on the resources of the Affected Zones they can
 * read. Scoped readers see the resource and the decision; who may waive also
 * sees the evaluations and their keys, and the Azure details need instance read. */
export function readPrecheckWaivers(
  db: Db,
  tenant: string,
  actor: AccessActor,
  setId: string,
) {
  return scopedRead(db, tenant, actor, "editor", async (trx, access) => {
    const own = (
      await sql<{
        revision: number;
      }>`select s.revision from change_set s where s.id=${setId} and not s.discarded and ${participant({ tenant, id: actor.id })}`.execute(
        trx,
      )
    ).rows[0];
    const reviewed = own
      ? undefined
      : await reviewedChangeSet(trx, tenant, setId, access.grants);
    if (!own && !reviewed) return;
    const affected =
      reviewed?.affected ??
      (await managementScopes(trx, tenant, setId, own?.revision ?? 0));
    const readable = new Set(
      affected.flatMap((r) =>
        r.zone && access.canReadZone(r.zone)
          ? [r.zone.managedNsgId.toLowerCase(), r.zone.subnetId.toLowerCase()]
          : [],
      ),
    );
    const reader = {
      full: access.instance,
      canWaive: administers(access.grants, affected),
    };
    return (await precheckWaivers(trx, setId))
      .filter(
        (waiver) =>
          access.instance || readable.has(waiver.resourceId.toLowerCase()),
      )
      .map((waiver) => readableWaiver(waiver, reader));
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
  // FOR UPDATE conflicts with the key-share lock a Commit of this set takes
  // before it compares the waivers with those of its pre-check. A grant or
  // withdrawal either precedes that comparison or sees the Commit.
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
  waiver: {
    resourceId: string;
    findings: readonly { assignmentId?: string; effect: string }[];
    keys: readonly string[];
  },
  reason: string,
  scopes: string[],
  replaced?: readonly string[],
): AuditEvent {
  const [finding] = waiver.findings;
  return {
    tenantId: tenant,
    actorId: actor.id,
    actor: actor.name,
    kind: "changeSets",
    action,
    setId,
    subject: setId + " · " + waiver.resourceId,
    reason,
    result: JSON.stringify({
      keys: waiver.keys,
      assignmentId: finding?.assignmentId,
      effect: finding?.effect,
      ...(replaced && { replaced }),
    }),
    scopes,
  };
}

/** Runs the policy pre-check again, so only the deny findings that Azure reports
 * now for this revision can be waived. The keys name every deny evaluation of
 * one assignment on one resource; the waiver covers exactly these. A new waiver
 * for the same assignment and resource replaces the previous one. */
export async function grantPrecheckWaiver(
  db: Db,
  tenant: string,
  actor: Admin,
  setId: string,
  revision: number,
  keys: readonly string[],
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
  const requested = [...new Set(keys)].sort();
  const { findings } = policy.evidence;
  const first = findings.find((f) => findingKey(f) === requested[0]);
  const group = first && denyGroups(findings).get(waiverId(first));
  if (!first || !group || !isDeepStrictEqual(group.keys, requested))
    return { status: 409, body: { reason: "findingChanged" } } as const;
  const covered = [
    ...new Map(
      findings
        .filter((f) => group.keys.includes(findingKey(f)))
        .map((f) => [findingKey(f), f]),
    ),
  ]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, f]) => f);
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
      const replaced = (
        await sql<{
          keys: string[];
        }>`delete from precheck_waiver where set_id=${setId} and assignment_id=${group.assignmentId} and resource_id=${group.resourceId}
          returning finding_keys as keys`.execute(trx)
      ).rows[0];
      const [row] = (
        await sql<{ grantedAt: Date }>`
        insert into precheck_waiver(set_id,assignment_id,resource_id,finding_keys,findings,reason,granted_by,granted_by_name)
        values(${setId},${group.assignmentId},${group.resourceId},${group.keys}::text[],${JSON.stringify(covered)}::jsonb,${reason.trim()},${actor.id},${actor.name})
        returning granted_at as "grantedAt"`.execute(trx)
      ).rows;
      if (!row) throw new Error("The waiver was not stored.");
      const waiver = {
        id: waiverId(first),
        keys: group.keys,
        resourceId: first.resourceId,
        findings: covered,
        reason: reason.trim(),
        grantedBy: actor.name,
        grantedAt: row.grantedAt.toISOString(),
        applies: true,
      };
      record(
        waiverEvent(
          tenant,
          actor,
          setId,
          "waivePolicyFinding",
          waiver,
          waiver.reason,
          waiverScopes(target.affected, first.resourceId),
          replaced?.keys,
        ),
      );
      return {
        status: 201,
        body: readableWaiver(waiver, {
          full: access.instance,
          canWaive: true,
        }),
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
        keys: string[];
        findings: {
          resourceId: string;
          assignmentId?: string;
          effect: string;
        }[];
      }>`select assignment_id as assignment,resource_id as resource,finding_keys as keys,findings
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
      const resourceId = row.findings[0]?.resourceId ?? row.resource;
      record(
        waiverEvent(
          tenant,
          actor,
          setId,
          "withdrawPolicyWaiver",
          { ...row, resourceId },
          "Withdrew the Pre-check waiver",
          waiverScopes(target.affected, resourceId),
        ),
      );
      return { status: 204 } as const;
    },
  );
}
