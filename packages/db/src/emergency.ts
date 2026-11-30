import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { sql, type Kysely } from "kysely";
import type { AccessGrant } from "@nsgfw/model/access";
import { hasRole } from "@nsgfw/model/access";
import type { PolicyFinding } from "@nsgfw/model/environments";
import type { Database } from "./index.js";
import type { Requirements } from "./approval-review.js";
import type { SessionActor } from "./access.js";

export interface EmergencyRequest {
  reason: string;
  reviewKey: string;
  waivers: Record<string, string>;
}
export function digestEvidence(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
export function findingKey(f: PolicyFinding & { resourceId: string }) {
  return digestEvidence([
    f.resourceId.toLowerCase(),
    f.assignmentId,
    f.effect.toLowerCase(),
    f.ruleName,
    f.displayName,
    f.reason,
  ]);
}
export function blockingEffect(effect: string) {
  return ["deny", "denyaction"].includes(effect.toLowerCase());
}
export function emergencyMissing(
  approvalMissing: string[],
  carriedZoneIds: readonly string[] | undefined,
) {
  return [
    ...new Set([
      ...approvalMissing,
      ...(carriedZoneIds ?? []).map((id) => "zone:" + id),
    ]),
  ];
}
export function owedScopes(requirements: Requirements, missing: string[]) {
  return requirements
    .filter((r) => missing.includes(r.scope))
    .map(({ scope, path, level }) => ({ scope, path, level }))
    .sort((a, b) => a.scope.localeCompare(b.scope));
}
export function emergencyAuthorized(
  grants: AccessGrant[],
  requirements: Requirements,
  missing: string[],
) {
  return (
    missing.length > 0 &&
    requirements.every((r) =>
      missing.includes(r.scope)
        ? hasRole(grants, "admin", r.path)
        : r.level !== "none" || hasRole(grants, "editor", r.path),
    )
  );
}
export async function freshEmergencySession(
  db: Kysely<Database>,
  tenant: string,
  actor: SessionActor,
) {
  return (
    (
      await sql`select from auth_session where tenant_id=${tenant} and object_id=${actor.id} and session_hash=${actor.sessionHash}
    and auth_time between clock_timestamp()-interval '15 minutes' and clock_timestamp()
    and least(expires_at,idle_until)>clock_timestamp() for share`.execute(db)
    ).rows.length > 0
  );
}
/** Names the Pre-check waiver of one assignment on one resource. */
export function waiverId(f: { resourceId: string; assignmentId: string }) {
  return digestEvidence([
    f.resourceId.toLowerCase(),
    f.assignmentId.toLowerCase(),
  ]);
}
type ResourceFinding = PolicyFinding & { resourceId: string };
/** Groups the deny findings by the Pre-check waiver that can cover them: one
 * assignment on one resource. An initiative or field restrictions can report
 * several evaluations of one assignment. */
export function denyGroups(findings: readonly ResourceFinding[]) {
  const groups = new Map<
    string,
    { assignmentId: string; resourceId: string; keys: string[] }
  >();
  for (const f of findings) {
    if (!blockingEffect(f.effect)) continue;
    const id = waiverId(f),
      key = findingKey(f);
    const group = groups.get(id) ?? {
      assignmentId: f.assignmentId.toLowerCase(),
      resourceId: f.resourceId.toLowerCase(),
      keys: [],
    };
    if (!group.keys.includes(key)) group.keys.push(key);
    groups.set(id, group);
  }
  for (const group of groups.values()) group.keys.sort();
  return groups;
}
/** Maps each covered finding key to its waiver. A waiver covers the deny
 * findings of its assignment on its resource while they are exactly the waived
 * ones; one more or one fewer counts as a changed finding. */
export function coveringWaivers<
  W extends { id: string; keys: readonly string[] },
>(findings: readonly ResourceFinding[], waivers: readonly W[]) {
  const groups = denyGroups(findings);
  const covered = new Map<string, W>();
  for (const waiver of waivers) {
    const keys = groups.get(waiver.id)?.keys;
    if (keys && isDeepStrictEqual(keys, [...waiver.keys].sort()))
      for (const key of keys) covered.set(key, waiver);
  }
  return covered;
}
/** Records whether a pre-check of this revision still reports exactly the waived findings. */
export async function matchPrecheckWaivers(
  db: Kysely<Database>,
  setId: string,
  revision: number,
  findings: readonly ResourceFinding[],
) {
  const groups = JSON.stringify([...denyGroups(findings).values()]);
  await sql`update precheck_waiver w set applies=coalesce((select g.keys=to_jsonb(w.finding_keys)
      from jsonb_to_recordset(${groups}::jsonb) g("assignmentId" text,"resourceId" text,keys jsonb)
      where g."assignmentId"=w.assignment_id and g."resourceId"=w.resource_id),false),checked_at=clock_timestamp()
    where w.set_id=${setId} and exists(select from change_set s where s.id=w.set_id and s.revision=${revision})`.execute(
    db,
  );
}
export async function waivedPolicyKeys(
  db: Kysely<Database>,
  context: import("./precheck.js").PrecheckContext,
  findings: readonly ResourceFinding[],
) {
  if (context.stage === "commit") {
    await matchPrecheckWaivers(db, context.setId, context.revision, findings);
    return new Set(coveringWaivers(findings, context.waivers).keys());
  }
  const { rows } = await sql<{
    assignment: string;
    resource: string;
    keys: string[];
  }>`
    select w.assignment_id as assignment,w.resource_id as resource,w.finding_keys as keys
    from precheck_waiver w join version_commit c on c.set_id=w.set_id where c.number=${context.version}`.execute(
    db,
  );
  const waived = new Set(
    coveringWaivers(
      findings,
      rows.map((row) => ({
        id: waiverId({
          resourceId: row.resource,
          assignmentId: row.assignment,
        }),
        keys: row.keys,
      })),
    ).keys(),
  );
  const emergency = await sql<{
    key: string;
  }>`select jsonb_object_keys(request->'waivers') as key from emergency_commit where version=${context.version}`.execute(
    db,
  );
  for (const { key } of emergency.rows) waived.add(key);
  return waived;
}
export interface PrecheckWaiver {
  id: string;
  /** The waived deny findings of one assignment on one resource. */
  keys: string[];
  resourceId: string;
  findings: (ResourceFinding & { ruleId?: string | null })[];
  reason: string;
  grantedBy: string;
  grantedAt: string;
  /** The latest pre-check reported exactly the waived findings. */
  applies: boolean;
}
export async function precheckWaivers(
  db: Kysely<Database>,
  setId: string,
): Promise<PrecheckWaiver[]> {
  const { rows } = await sql<{
    keys: string[];
    assignmentId: string;
    resource: string;
    findings: PrecheckWaiver["findings"];
    reason: string;
    grantedBy: string;
    grantedAt: Date;
    applies: boolean;
  }>`select finding_keys as keys,assignment_id as "assignmentId",resource_id as resource,findings,reason,
      granted_by_name as "grantedBy",granted_at as "grantedAt",applies
    from precheck_waiver where set_id=${setId} order by granted_at,assignment_id,resource_id`.execute(
    db,
  );
  return rows.map(({ assignmentId, resource, ...row }) => ({
    id: waiverId({ resourceId: resource, assignmentId }),
    ...row,
    resourceId: row.findings[0]?.resourceId ?? resource,
    grantedAt: row.grantedAt.toISOString(),
  }));
}
/** Names the waivers of a Change set, so a Commit can tell whether one was
 * granted or withdrawn after its pre-check. */
export async function precheckWaiverKey(db: Kysely<Database>, setId: string) {
  return waiverKey(await precheckWaivers(db, setId));
}
export function waiverKey(waivers: readonly PrecheckWaiver[]) {
  return digestEvidence(
    waivers
      .map((w) => [w.id, [...w.keys].sort()] as const)
      .sort(([a], [b]) => a.localeCompare(b)),
  );
}
/** Scoped readers see the resource and the effect of a finding. Readers who
 * may waive also see the evaluation's name and reason; the Azure details need
 * instance read. */
export function readableFinding<
  F extends PolicyFinding & { resourceId: string },
>(finding: F, reader: { full: boolean; canWaive: boolean }) {
  if (reader.full) return finding;
  return {
    resourceId: finding.resourceId,
    effect: finding.effect,
    ...(reader.canWaive && {
      displayName: finding.displayName,
      reason: finding.reason,
    }),
  };
}
/** Scoped readers see the resource and the decision. Readers who may waive
 * also see each evaluation's name and reason, the keys and the waiver ID, which
 * is derived from the assignment. */
export function readableWaiver(
  waiver: PrecheckWaiver,
  reader: { full: boolean; canWaive: boolean },
) {
  if (reader.full) return waiver;
  const { id, keys, findings, ...rest } = waiver;
  return {
    ...rest,
    ...(reader.canWaive && { id, keys }),
    findings: findings.map((f) => readableFinding(f, reader)),
  };
}
export async function emergencyScopeKey(
  db: Kysely<Database>,
  setId: string,
  requirements: Requirements,
  missing: string[],
) {
  const { rows } = await sql<{
    stamp: string;
  }>`select xmin::text as stamp from change_set_submission where set_id=${setId}`.execute(
    db,
  );
  return digestEvidence([
    rows[0]?.stamp,
    requirements.map(({ scope, path, level }) => [scope, path, level]),
    owedScopes(requirements, missing),
  ]);
}
