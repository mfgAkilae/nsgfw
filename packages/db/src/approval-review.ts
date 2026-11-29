import { recoveryStatus } from "./instance-recovery.js";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { type Transaction, type Kysely, sql } from "kysely";
import { hasRole, type AccessGrant } from "@nsgfw/model/access";
import {
  computeDraftPreview,
  translateDraft,
  type DraftInput,
} from "@nsgfw/engine";
import type { Database } from "./index.js";
import {
  committedZonePath,
  type AccessActor,
  lockAccess,
  scopeNodes,
  zonePath,
  sessionGrants,
} from "./access.js";
import { contributions, isChangeSetAuthor } from "./change-sets.js";
import {
  scopeApprovalLevels,
  effectiveApprovalLevel,
} from "./scoped-approval.js";
import { auditTransaction, type AuditEvent } from "./audit-log.js";
import { loadPreviewSource, materializePreview } from "./draft-previews.js";
import { scopedRead, type CoverageAccess } from "./coverage-access.js";

type Db = Kysely<Database>;
export type Requirements = {
  scope: string;
  path: string[];
  level: import("./commit-policy.js").ApprovalLevel;
  environment?: string;
  zoneName?: string;
  artifact: object;
}[];
export async function approvalRequirements(
  db: Db,
  tenant: string,
  draft: DraftInput,
  translated: ReturnType<typeof translateDraft>,
): Promise<Requirements> {
  const nodes = await scopeNodes(db, tenant);
  const levels = await scopeApprovalLevels(db, tenant);
  const ids = new Set([
    ...translated.preview.affectedZoneIds,
    ...(draft.imports ?? []).map((entry) => entry.zoneId),
  ]);
  if (!ids.size)
    return [
      {
        scope: "instance",
        path: ["instance"],
        level: effectiveApprovalLevel(levels, ["instance"]),
        artifact: {},
      },
    ];
  return Array.from(ids, (id) => {
    const previous = draft.baseline.zones.find((z) => z.id === id);
    const candidate = draft.candidate.zones.find((z) => z.id === id);
    const resolved = previous
      ? committedZonePath(nodes, previous)
      : zonePath(nodes, id, candidate);
    // An instance-wide grant still covers a pending or retired Zone when discovery
    // cannot currently prove the complete VNet hierarchy.
    const path = resolved.length ? resolved : ["instance"];
    const zone = previous ?? candidate;
    const levelPath =
      resolved.length || !zone
        ? path
        : [
            "zone:" + id,
            "vnet:" + zone.vnetId.toLowerCase(),
            "subscription:" + (zone.vnetId.toLowerCase().split("/")[2] ?? ""),
            "environment:" + zone.environmentId,
            "instance",
          ];
    const nsg = translated.snapshot.nsgs.find((n) => n.zoneId === id);
    const content = (direction: "inbound" | "outbound") =>
      [...(nsg?.[direction] ?? [])]
        .sort((a, b) => a.priority - b.priority)
        .map(
          ({
            access,
            protocol,
            source,
            destination,
            sourcePorts,
            destinationPorts,
          }) => ({
            access,
            protocol,
            source,
            destination,
            sourcePorts,
            destinationPorts,
          }),
        );
    return {
      ...(zone && {
        environment:
          nodes.get("environment:" + zone.environmentId)?.name ??
          zone.environmentId,
        zoneName: zone.name,
      }),
      scope: "zone:" + id,
      path,
      level: effectiveApprovalLevel(levels, levelPath),
      artifact: { inbound: content("inbound"), outbound: content("outbound") },
    };
  });
}

// Protected Zones use Review evidence. The human committer needs Editor
// authority in the remaining Zones.
export function missingCommitEditorScopes(
  requirements: Requirements,
  grants: AccessGrant[],
) {
  return requirements
    .filter((r) => r.level === "none" && !hasRole(grants, "editor", r.path))
    .map((r) => r.scope);
}

async function validApprovals(
  db: Db,
  tenant: string,
  setId: string,
  revision: number,
  requirements: Requirements,
) {
  const required = requirements.filter((r) => r.level !== "none");
  if (!required.length) return [];
  const { rows } = await sql<{
    scope: string;
    approver: string;
    at: string;
    revision: number;
  }>`with requirements as (
    select * from jsonb_to_recordset(${JSON.stringify(required)}::jsonb) as r(scope text,path text[],level text,artifact jsonb)
  ), reviewed as (
    select r.*,a.approver_id,a.approved_at,a.revision from requirements r join change_set_approval a
      on a.scope=r.scope and a.artifact=r.artifact and a.invalidated_at is null
    join change_set_submission u on u.set_id=a.set_id and u.revision=${revision} and not u.policy_pending
    where u.set_id=${setId}
  ), authors as (${contributions(sql`${setId}::uuid`)}),
  active as materialized (
    select object_id,instance_admin,group_ids,group_checked_at from auth_session
      where tenant_id=${tenant} and object_id in (select approver_id from reviewed)
        and least(expires_at,idle_until)>clock_timestamp() order by session_hash for share
  ), membership as materialized (
    select object_id::text as object_id,groups,checked_at from bearer_membership
    where tenant_id=${tenant} and object_id::text in(select lower(approver_id) from reviewed)
    order by object_id for share
  )
  select r.scope,r.approver_id as approver,r.approved_at::text as at,r.revision from reviewed r
    where (r.level<>'four-eyes' or not exists(select from authors where lower(author_id)=lower(r.approver_id)))
      and (exists(select from active where object_id=r.approver_id and instance_admin and 'instance'=any(r.path))
      or exists(select from scope_assignment g where g.tenant_id=${tenant} and g.scope=any(r.path)
        and g.role in ('admin','approver') and (
          (g.kind='user' and g.principal_id::text=lower(r.approver_id)) or
          (g.kind='group' and exists(select from membership where object_id=lower(r.approver_id)
            and checked_at between clock_timestamp()-interval '15 minutes' and clock_timestamp() and g.principal_id::text=any(groups))))))
    order by r.scope,r.approved_at,r.approver_id`.execute(db);
  return rows;
}

export async function missingApprovals(
  db: Db,
  tenant: string,
  setId: string,
  revision: number,
  requirements: Requirements,
) {
  const valid = await validApprovals(db, tenant, setId, revision, requirements);
  const approved = new Set(valid.map((approval) => approval.scope));
  return requirements
    .filter((r) => r.level !== "none" && !approved.has(r.scope))
    .map((r) => r.scope);
}

export type Decision = "submit" | "approve" | "reject" | "withdraw";
type Reviewer = AccessActor & { name: string };
export interface ReviewIntent {
  setId: string;
  revision: number;
  artifactKey: string;
}
export function decideReview(
  db: Db,
  tenant: string,
  actor: Reviewer,
  setId: string,
  revision: number,
  decision: Decision,
  comment: string,
  evidence?: object,
) {
  return auditTransaction(db, async (trx, record) => {
    return applyReview(
      trx,
      record,
      tenant,
      actor,
      setId,
      revision,
      decision,
      comment,
      undefined,
      evidence,
    );
  });
}
export async function applyReview(
  trx: Transaction<Database>,
  record: (event: AuditEvent) => void,
  tenant: string,
  actor: Reviewer,
  setId: string,
  revision: number,
  decision: Decision,
  comment: string,
  expected?: ReviewIntent,
  evidence?: object,
) {
  if ((await recoveryStatus(trx, "share")).mode !== "normal")
    return { status: 409 } as const;
  await lockAccess(trx, true);
  const {
    rows: [set],
  } = await sql<{
    owner_id: string;
    revision: number;
    description: string;
    submissionVersion: string | null;
    pathHold: string | null;
    submitted: boolean;
    ready: boolean;
    seen: unknown;
  }>`select s.owner_id,s.revision,s.description,(select u.xmin::text from change_set_submission u where u.set_id=s.id) as "submissionVersion",
    p.result #>> '{toolPaths,hold}' as "pathHold", p.result->'preview' as seen,
    exists(select from change_set_submission where set_id=s.id and revision=s.revision and not policy_pending) as submitted,
    p.summary->>'status'='ready' as ready
    from change_set s left join change_set_preview p on p.set_id=s.id and p.revision=s.revision where s.id=${setId} and s.tenant_id=${tenant} and not s.discarded
    and not exists(select from version_commit c where c.set_id=s.id) for update of s`.execute(
    trx,
  );
  const grants = await sessionGrants(
    trx,
    tenant,
    actor,
    decision === "approve",
  );
  if (
    !set ||
    !hasRole(
      grants,
      decision === "submit"
        ? "editor"
        : decision === "withdraw"
          ? "viewer"
          : "approver",
    )
  )
    return { status: 403 } as const;
  if (decision === "submit" && set.owner_id !== actor.id)
    return { status: 403 } as const;
  if (
    set.revision !== revision ||
    (decision === "submit" ? set.submitted : !set.submitted)
  )
    return { status: 409 } as const;
  const requiresReady = decision === "approve" || decision === "submit";
  if (
    requiresReady &&
    (!set.ready ||
      (
        await sql`select from rebase_conflict where set_id=${setId} and resolved_revision is null limit 1`.execute(
          trx,
        )
      ).rows.length)
  )
    return { status: 409 } as const;
  const source = await loadPreviewSource(trx, { set_id: setId, revision });
  if (!source) return { status: 409 } as const;
  const draft = materializePreview(source),
    translation = translateDraft(draft);
  const current = computeDraftPreview(draft, translation);
  if (
    requiresReady &&
    (current.status !== "ready" ||
      !isDeepStrictEqual(
        set.seen,
        JSON.parse(JSON.stringify(current.preview)) as unknown,
      ))
  )
    return { status: 409 } as const;
  const requirements = await approvalRequirements(
    trx,
    tenant,
    draft,
    translation,
  );
  const eligible = requirements.filter(
    (r) => r.level !== "none" && hasRole(grants, "approver", r.path),
  );
  let audited = decision === "submit" ? requirements : eligible;
  if (decision === "submit") {
    if (
      !set.description.trim() ||
      (set.pathHold && (set.pathHold !== "closingToolPath" || !comment.trim()))
    )
      return { status: 409 } as const;
    await sql`insert into change_set_submission(set_id,revision,submitted_by,policy_review) values(${setId},${revision},${actor.id},${JSON.stringify(evidence ?? null)}::jsonb) on conflict(set_id) do update set policy_review=excluded.policy_review,policy_pending=false,revision=excluded.revision,submitted_by=excluded.submitted_by,submitted_at=clock_timestamp()`.execute(
      trx,
    );
  } else if (decision === "approve") {
    if (!("sessionHash" in actor)) return { status: 403 } as const;
    const author = await isChangeSetAuthor(trx, setId, actor.id);
    const covered = eligible.filter((r) => r.level !== "four-eyes" || !author);
    audited = covered;
    if (!covered.length) return { status: 403 } as const;
    const artifactKey = createHash("sha256")
      .update(JSON.stringify([set.submissionVersion, covered]))
      .digest("hex");
    if (expected && expected.artifactKey !== artifactKey)
      return { status: 409 } as const;
    const {
      rows: [session],
    } = await sql<{
      fresh: boolean;
    }>`select auth_time between clock_timestamp()-interval '15 minutes' and clock_timestamp() as fresh from auth_session where session_hash=${actor.sessionHash} and object_id=${actor.id} and tenant_id=${tenant} and least(expires_at,idle_until)>clock_timestamp() for share`.execute(
      trx,
    );
    if (!session) return { status: 403 } as const;
    if (!session.fresh)
      return { status: 428, intent: { setId, revision, artifactKey } } as const;
    for (const r of covered) {
      await sql`update change_set_approval set invalidated_at=clock_timestamp() where set_id=${setId} and scope=${r.scope} and approver_id=${actor.id} and invalidated_at is null and artifact<>${JSON.stringify(r.artifact)}::jsonb`.execute(
        trx,
      );
      await sql`insert into change_set_approval(set_id,revision,scope,approver_id,artifact) values(${setId},${revision},${r.scope},${actor.id},${JSON.stringify(r.artifact)}::jsonb) on conflict do nothing`.execute(
        trx,
      );
    }
  } else if (decision === "reject") {
    if (!eligible.length || !comment.trim()) return { status: 403 } as const;
    await sql`delete from change_set_submission where set_id=${setId}`.execute(
      trx,
    );
    await sql`update change_set_approval set invalidated_at=clock_timestamp() where set_id=${setId} and invalidated_at is null`.execute(
      trx,
    );
  } else {
    const withdrawn =
      await sql`update change_set_approval set invalidated_at=clock_timestamp() where set_id=${setId} and approver_id=${actor.id} and invalidated_at is null returning id`.execute(
        trx,
      );
    if (!withdrawn.rows.length) return { status: 403 } as const;
  }
  record({
    tenantId: tenant,
    actorId: actor.id,
    actor: actor.name,
    kind: "changeSets",
    action: decision,
    subject: setId,
    setId,
    reason: comment || decision,
    result: "success",
    scopes: audited.map((r) => r.scope),
  });
  return { status: 204 } as const;
}

export function reviewInbox(db: Db, tenant: string, actor: AccessActor) {
  return scopedRead(
    db,
    tenant,
    actor,
    "viewer",
    (trx, access) => submittedReviews(trx, tenant, actor, access),
    { currentMembership: true },
  );
}

export async function submittedReviews(
  trx: Db,
  tenant: string,
  actor: AccessActor,
  access: CoverageAccess,
) {
  const publicationGrants = await sessionGrants(trx, tenant, actor);
  const { rows } = await sql<{
    id: string;
    revision: number;
    owner_id: string;
    ready: boolean | null;
    participant: boolean;
    policy_review: {
      revision: number;
      findings: (import("@nsgfw/model/environments").PolicyFinding & {
        resourceId: string;
        ruleId?: string | null;
      })[];
      unverifiedDeletes: string[];
    } | null;
  }>`select s.id,s.revision,s.owner_id,u.policy_review,
      p.summary->>'status'='ready' and not exists(select from rebase_conflict c where c.set_id=s.id and c.resolved_revision is null) as ready,
      (s.owner_id=${actor.id} or exists(select from change_set_coeditor e where e.set_id=s.id and e.editor_id=lower(${actor.id}))) as participant
      from change_set s join change_set_submission u on u.set_id=s.id and u.revision=s.revision and not u.policy_pending
      left join change_set_preview p on p.set_id=s.id and p.revision=s.revision
      where s.tenant_id=${tenant} and not s.discarded and not exists(select from version_commit v where v.set_id=s.id) order by u.submitted_at,s.id`.execute(
    trx,
  );
  const result = [];
  for (const row of rows) {
    const source = await loadPreviewSource(trx, {
      set_id: row.id,
      revision: row.revision,
    });
    if (!source) continue;
    const draft = materializePreview(source);
    const requirements = await approvalRequirements(
      trx,
      tenant,
      draft,
      translateDraft(draft),
    );
    const eligible = requirements.filter(
      (r) => r.level !== "none" && hasRole(access.grants, "approver", r.path),
    );
    const manual = requirements.filter((r) => r.level === "none");
    const canClaim =
      row.owner_id === "tool:rule-expiry" &&
      manual.length > 0 &&
      missingCommitEditorScopes(requirements, publicationGrants).length === 0;
    if (!row.participant && !eligible.length && !canClaim) continue;
    const valid = await validApprovals(
      trx,
      tenant,
      row.id,
      row.revision,
      requirements,
    );
    const approved = new Set(valid.map((a) => a.scope));
    const missing = requirements
      .filter((r) => r.level !== "none" && !approved.has(r.scope))
      .map((r) => r.scope);
    const author = await isChangeSetAuthor(trx, row.id, actor.id);
    const visibleResources = new Set(
      [...draft.baseline.zones, ...draft.candidate.zones]
        .filter((z) => access.canReadZone(z))
        .flatMap((z) => [
          z.managedNsgId.toLowerCase(),
          z.subnetId.toLowerCase(),
        ]),
    );
    const visibleResource = (id: string) =>
      access.instance || visibleResources.has(id.toLowerCase());
    result.push({
      id: row.id,
      waitingForApproval:
        row.ready === true &&
        "sessionHash" in actor &&
        eligible.some(
          (r) =>
            missing.includes(r.scope) && (r.level !== "four-eyes" || !author),
        ),
      waitingForCommit:
        row.ready === true &&
        row.participant &&
        !missing.length &&
        hasRole(publicationGrants, "editor") &&
        missingCommitEditorScopes(requirements, publicationGrants).length === 0,
      revision: row.revision,
      ...(row.policy_review && {
        policy: {
          revision: row.policy_review.revision,
          findings: row.policy_review.findings
            .filter((f) => visibleResource(f.resourceId))
            .map((f) =>
              access.instance
                ? f
                : { resourceId: f.resourceId, effect: f.effect },
            ),
          unverifiedDeletes:
            row.policy_review.unverifiedDeletes.filter(visibleResource),
        },
      }),
      canClaim,
      canReview: row.participant || eligible.length > 0,
      state: missing.length ? "submitted" : "approved",
      canApprove:
        "sessionHash" in actor &&
        eligible.some((r) => r.level !== "four-eyes" || !author),
      canReject: eligible.some((r) =>
        hasRole(publicationGrants, "approver", r.path),
      ),
      canWithdraw:
        (
          await sql`select from change_set_approval where set_id=${row.id} and approver_id=${actor.id} and invalidated_at is null limit 1`.execute(
            trx,
          )
        ).rows.length > 0,
      scopes: requirements
        .filter((r) => hasRole(access.grants, "viewer", r.path))
        .map((r) => ({
          scope: r.scope,
          environment: r.environment,
          name: r.zoneName ?? r.scope,
          excludedAuthor:
            author &&
            r.level === "four-eyes" &&
            hasRole(access.grants, "approver", r.path),
          level: r.level,
          missing: missing.includes(r.scope),
          approvals: valid
            .filter((a) => a.scope === r.scope)
            .map((a) => ({
              approver: a.approver,
              at: a.at,
              revision: a.revision,
            })),
        })),
    });
  }
  return result;
}

export async function invalidateRebasedApprovals(
  db: Db,
  tenant: string,
  setId: string,
  revision: number,
) {
  const active =
    await sql`select from change_set_approval where set_id=${setId} and invalidated_at is null limit 1`.execute(
      db,
    );
  if (!active.rows.length) return;
  const source = await loadPreviewSource(db, { set_id: setId, revision });
  let requirements: Requirements = [];
  if (source) {
    const draft = materializePreview(source);
    const preview = computeDraftPreview(draft);
    if (preview.status === "ready")
      requirements = await approvalRequirements(
        db,
        tenant,
        draft,
        translateDraft(draft),
      );
  }
  const evidence = Object.fromEntries(
    requirements.map((r) => [r.scope, r.artifact]),
  );
  await sql`update change_set_approval set invalidated_at=clock_timestamp() where set_id=${setId} and invalidated_at is null and artifact is distinct from (${JSON.stringify(evidence)}::jsonb -> scope)`.execute(
    db,
  );
}
