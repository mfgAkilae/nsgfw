import { createHash } from "node:crypto";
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
/** Records whether a pre-check of this revision still reports each waived finding. */
export async function matchPrecheckWaivers(
  db: Kysely<Database>,
  setId: string,
  revision: number,
  findingKeys: readonly string[],
) {
  await sql`update precheck_waiver w set applies=w.finding_key=any(${[...findingKeys]}::text[]),checked_at=clock_timestamp()
    where w.set_id=${setId} and exists(select from change_set s where s.id=w.set_id and s.revision=${revision})`.execute(
    db,
  );
}
export async function waivedPolicyKeys(
  db: Kysely<Database>,
  context: import("./precheck.js").PrecheckContext,
  findingKeys?: readonly string[],
) {
  if (context.stage === "commit" && findingKeys)
    await matchPrecheckWaivers(
      db,
      context.setId,
      context.revision,
      findingKeys,
    );
  const { rows } =
    context.stage === "commit"
      ? await sql<{
          key: string;
        }>`select finding_key as key from precheck_waiver where set_id=${context.setId}`.execute(
          db,
        )
      : await sql<{ key: string }>`
    select jsonb_object_keys(request->'waivers') as key from emergency_commit where version=${context.version}
    union select w.finding_key from precheck_waiver w join version_commit c on c.set_id=w.set_id where c.number=${context.version}`.execute(
          db,
        );
  return new Set(rows.map((row) => row.key));
}
export interface PrecheckWaiver {
  id: string;
  key: string;
  resourceId: string;
  finding: PolicyFinding & { resourceId: string; ruleId?: string | null };
  reason: string;
  grantedBy: string;
  grantedAt: string;
  /** The latest pre-check reported the waived finding. */
  applies: boolean;
}
export async function precheckWaivers(
  db: Kysely<Database>,
  setId: string,
): Promise<PrecheckWaiver[]> {
  const { rows } = await sql<{
    key: string;
    assignmentId: string;
    resource: string;
    finding: PrecheckWaiver["finding"];
    reason: string;
    grantedBy: string;
    grantedAt: Date;
    applies: boolean;
  }>`select finding_key as key,assignment_id as "assignmentId",resource_id as resource,finding,reason,
      granted_by_name as "grantedBy",granted_at as "grantedAt",applies
    from precheck_waiver where set_id=${setId} order by granted_at,assignment_id,resource_id`.execute(
    db,
  );
  return rows.map(({ assignmentId, resource, ...row }) => ({
    id: waiverId({ resourceId: resource, assignmentId }),
    ...row,
    resourceId: row.finding.resourceId,
    grantedAt: row.grantedAt.toISOString(),
  }));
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
