import { recoveryStatus } from "./instance-recovery.js";
import { isDeepStrictEqual } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { type Transaction, type Kysely, sql } from "kysely";
import { atLeast, hasRole, type AccessGrant } from "@nsgfw/model/access";
import {
  engineVersion,
  armSecurityRules,
  computeDraftPreview,
  storedPreview,
  versionWriteState,
  TranslationValidationError,
  type Finding,
  type PreviewEdit,
  translateDraft,
  isLayoutOnlyDraft,
  type DraftInput,
  type ResourceWrite,
} from "@nsgfw/engine";
import type { Database } from "./index.js";
import {
  committedZonePath,
  type AccessActor,
  type ScheduledActor,
  lockAccess,
  scopeNodes,
  zonePath,
  sessionGrants,
} from "./access.js";
import {
  administers,
  contributions,
  isChangeSetAuthor,
} from "./change-sets.js";
import {
  scopeApprovalLevels,
  effectiveApprovalLevel,
} from "./scoped-approval.js";
import { auditTransaction, zoneScopes, type AuditEvent } from "./audit-log.js";
import { failSchedule } from "./commit-schedules.js";
import { loadPreviewSource, materializePreview } from "./draft-previews.js";
import { validInventoryProposal } from "./inventory-flags.js";
import {
  coveringWaivers,
  findingKey,
  precheckWaivers,
  readableFinding,
  readableWaiver,
} from "./emergency.js";
import {
  reviewedProjection,
  visibleMemberWrites,
} from "./preview-projection.js";
import {
  scopedRead,
  coverageFromGrants,
  type CoverageAccess,
} from "./coverage-access.js";

import type {
  HandoverConfirmation,
  HandoverEvidence,
  ReadWriterEvidence,
  Rule,
} from "@nsgfw/model";
import {
  boundHandover,
  handoverMatches,
  handoverState,
  type StoredHandover,
} from "./writer-handover.js";

type Db = Kysely<Database>;
export type Requirements = {
  scope: string;
  path: string[];
  level: import("./commit-policy.js").ApprovalLevel;
  environment?: string;
  zoneName?: string;
  artifact: object;
  zone?: Pick<
    import("@nsgfw/model").Zone,
    "id" | "vnetId" | "environmentId" | "managedNsgId" | "subnetId"
  >;
  rules: ReturnType<typeof armSecurityRules>;
  content: object[];
}[];
export async function approvalRequirements(
  db: Db,
  tenant: string,
  draft: DraftInput,
  translated: ReturnType<typeof translateDraft>,
): Promise<Requirements> {
  if (isLayoutOnlyDraft(draft.edits, translated.preview)) return [];
  const nodes = await scopeNodes(db, tenant);
  const levels = await scopeApprovalLevels(db, tenant);
  const ids = new Set([
    ...translated.preview.affectedZoneIds,
    ...(draft.imports ?? []).map((entry) => entry.zoneId),
  ]);
  const membership = [
    ...(translated.preview.managedAsgs ?? []),
    ...(translated.preview.privateEndpoints ?? []),
  ];
  const membershipEvidence = membership.length
    ? {
        managedAsgReview: createHash("sha256")
          .update(JSON.stringify(membership))
          .digest("hex"),
      }
    : {};
  if (!ids.size)
    return [
      {
        scope: "instance",
        path: ["instance"],
        level: effectiveApprovalLevel(levels, ["instance"]),
        artifact: membershipEvidence,
        rules: [],
        content: membership.length ? [membershipEvidence] : [],
      },
    ];
  // An NSG rule names a Managed ASG, not its members. Another Commit can add
  // members without changing that text, so the reviewed content also holds
  // a digest of the members of each Managed ASG the Zone's NSG rules name
  // (ADR 0007). A digest keeps Approval rows small for large ASGs.
  const asgMembers = new Map<string, Set<string>>();
  for (const object of translated.snapshot.base.addresses) {
    if (object.kind !== "managedAsg") continue;
    for (const workload of object.workloads) {
      const asg =
        workload.kind === "nic" ? workload.managedAsgId?.toLowerCase() : "";
      if (!asg) continue;
      const members = asgMembers.get(asg) ?? new Set<string>();
      members.add(workload.id.toLowerCase());
      asgMembers.set(asg, members);
    }
  }
  const asgDigests = new Map(
    Array.from(asgMembers, ([asg, members]) => [
      asg,
      createHash("sha256")
        .update(JSON.stringify([...members].sort()))
        .digest("hex"),
    ]),
  );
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
    const rules = nsg ? armSecurityRules(nsg) : [];
    const named = [
      ...new Set(
        [...(nsg?.inbound ?? []), ...(nsg?.outbound ?? [])].flatMap((rule) =>
          [...rule.source, ...rule.destination]
            .map((value) => value.toLowerCase())
            .filter((value) => asgDigests.has(value)),
        ),
      ),
    ].sort();
    const managedAsgMembers = named.length
      ? [
          {
            managedAsgMembers: Object.fromEntries(
              named.map((asg) => [asg, asgDigests.get(asg)]),
            ),
          },
        ]
      : [];
    return {
      rules,
      content: [
        ...(membership.length ? [membershipEvidence] : []),
        ...managedAsgMembers,
        ...rules.map(({ properties }) =>
          Object.fromEntries(
            Object.entries(properties).filter(([key]) => key !== "priority"),
          ),
        ),
      ],
      ...(zone && {
        zone: {
          id: zone.id,
          vnetId: zone.vnetId,
          environmentId: zone.environmentId,
          managedNsgId: zone.managedNsgId,
          subnetId: zone.subnetId,
        },
        environment:
          nodes.get("environment:" + zone.environmentId)?.name ??
          zone.environmentId,
        zoneName: zone.name,
      }),
      scope: "zone:" + id,
      path,
      level: effectiveApprovalLevel(levels, levelPath),
      artifact: {
        ...membershipEvidence,
        inbound: content("inbound"),
        outbound: content("outbound"),
      },
    };
  });
}

function handoverApprovalArtifacts(
  requirements: Requirements,
  revision: number,
  confirmation: Awaited<ReturnType<typeof boundHandover>>,
): Requirements {
  const id = confirmation?.revision === revision ? confirmation.id : undefined;
  if (!id || !confirmation) return requirements;
  const scopes = new Set(
    confirmation.evidence.map(({ zoneId }) => "zone:" + zoneId),
  );
  return requirements.map((requirement) =>
    scopes.has(requirement.scope)
      ? {
          ...requirement,
          artifact: { ...requirement.artifact, handoverConfirmationId: id },
        }
      : requirement,
  );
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
  const scoped = requirements.filter((r) => r.level !== "none");
  if (!scoped.length) return [];
  const required = handoverApprovalArtifacts(
    scoped,
    revision,
    await boundHandover(db, setId),
  );
  const { rows } = await sql<{
    scope: string;
    approver: string;
    at: string;
    revision: number;
  }>`with requirements as (
    select * from jsonb_to_recordset(${JSON.stringify(required.map(({ scope, path, level, artifact, content }) => ({ scope, path, level, artifact, content })))}::jsonb) as r(scope text,path text[],level text,artifact jsonb,content jsonb)
  ), reviewed as (
    select r.*,a.approver_id,a.approved_at,a.revision from requirements r join change_set_approval a
      on a.scope=r.scope and a.invalidated_at is null and
        (case when a.seen is null and a.legacy_content is null then a.revision=${revision} and a.artifact=r.artifact
         else coalesce(a.seen->'content',a.legacy_content)=r.content and
           (a.artifact->'handoverConfirmationId') is not distinct from (r.artifact->'handoverConfirmationId') end)
    join change_set_submission u on u.set_id=a.set_id and u.revision=${revision} and not u.policy_pending
    where u.set_id=${setId}
  ), authors as (${contributions(sql`${setId}::uuid`, false)}),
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

export function approvalViewKey(
  reviewer: string,
  setId: string,
  revision: number,
  snapshot: string,
  submission: string | null,
  description: string,
  ticket: string,
  covered: Requirements,
) {
  const scopes = covered
    .map(({ scope, level }) => ({ scope, level }))
    .sort((a, b) => a.scope.localeCompare(b.scope));
  return createHash("sha256")
    .update(
      JSON.stringify([
        reviewer,
        setId,
        revision,
        snapshot,
        submission,
        description,
        ticket,
        scopes,
      ]),
    )
    .digest("hex");
}
export type Decision = "submit" | "approve" | "reject" | "withdraw";
type Reviewer = AccessActor & { name: string };
export interface ReviewIntent {
  setId: string;
  revision: number;
  artifactKey: string;
  handoverConfirmationId?: string;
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
  readWriters?: ReadWriterEvidence,
  handoverKey?: string,
  handoverConfirmationId?: string,
  displayedPreviewKey?: string,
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
      readWriters,
      handoverKey,
      handoverConfirmationId,
      displayedPreviewKey,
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
  readWriters?: ReadWriterEvidence,
  handoverKey?: string,
  handoverConfirmationId?: string,
  displayedPreviewKey?: string,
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
    ticket: string;
    submissionVersion: string | null;
    pathHold: string | null;
    submitted: boolean;
    ready: boolean;
    result: import("@nsgfw/engine").DraftPreview | null;
  }>`select s.owner_id,s.revision,s.description,s.ticket,(select u.xmin::text from change_set_submission u where u.set_id=s.id) as "submissionVersion",
    p.result #>> '{toolPaths,hold}' as "pathHold", p.result,
    exists(select from change_set_submission where set_id=s.id and revision=s.revision and not policy_pending) as submitted,
    p.summary->>'status'='ready' as ready
    from change_set s left join change_set_preview p on p.set_id=s.id and p.revision=s.revision where s.id=${setId} and s.tenant_id=${tenant} and not s.discarded
    and not exists(select from version_commit c where c.set_id=s.id) for update of s`.execute(
    trx,
  );
  const grants = await sessionGrants(trx, tenant, actor, true);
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
  if (decision === "reject" && set.owner_id === "tool:retranslation")
    return { status: 403 } as const;
  if (decision === "submit" && set.owner_id !== actor.id)
    return { status: 403 } as const;
  if (set.revision !== revision || (decision !== "submit" && !set.submitted))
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
        set.result && "preview" in set.result
          ? storedPreview(set.result.preview)
          : null,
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
  let audited = (decision === "submit" ? requirements : eligible).map(
    (r) => r.scope,
  );
  if (decision === "submit") {
    if (
      !set.description.trim() ||
      (set.pathHold && (set.pathHold !== "closingToolPath" || !comment.trim()))
    )
      return { status: 409 } as const;
    const state = await handoverState(
      trx,
      tenant,
      setId,
      revision,
      grants,
      "editor",
      readWriters,
    );
    const currentGrants = await sessionGrants(trx, tenant, actor, true);
    if (
      state.restricted ||
      !hasRole(currentGrants, "editor") ||
      state.paths.some((path) => !hasRole(currentGrants, "editor", path))
    )
      return { status: 403 } as const;
    const previous = set.submitted
      ? await boundHandover(trx, setId)
      : undefined;
    const stale = set.submitted && !handoverMatches(state, previous, revision);
    if (set.submitted && !stale) return { status: 409 } as const;
    if ((state.required || stale || handoverKey) && handoverKey !== state.key)
      return {
        status: 409,
        body: { reason: "writerHandoverChanged" },
      } as const;
    const confirmation: HandoverConfirmation | null = handoverKey
      ? {
          id: randomUUID(),
          key: state.key,
          revision,
          actorId: actor.id,
          actor: actor.name,
          at: new Date().toISOString(),
          evidence: state.evidence,
        }
      : null;
    await sql`insert into change_set_submission(set_id,revision,submitted_by,policy_review,handover) values(${setId},${revision},${actor.id},${JSON.stringify(evidence ?? null)}::jsonb,${JSON.stringify(confirmation)}::jsonb) on conflict(set_id) do update set policy_review=excluded.policy_review,handover=excluded.handover,policy_pending=false,revision=excluded.revision,submitted_by=excluded.submitted_by,submitted_at=clock_timestamp()`.execute(
      trx,
    );
    if (stale) {
      const scopes = [
        ...new Set(
          [
            ...(previous?.evidence ?? []),
            ...(confirmation?.evidence ?? []),
          ].map(({ zoneId }) => "zone:" + zoneId),
        ),
      ];
      await sql`update change_set_approval set invalidated_at=clock_timestamp()
        where set_id=${setId} and invalidated_at is null and scope=any(${scopes}::text[])`.execute(
        trx,
      );
    }
    for (const confirmed of confirmation?.evidence ?? []) {
      const zone = draft.candidate.zones.find(
        (zone) => zone.id === confirmed.zoneId,
      );
      record({
        tenantId: tenant,
        actorId: actor.id,
        actor: actor.name,
        kind: "changeSets",
        action: "confirmWriterHandover",
        subject: confirmed.zoneId,
        setId,
        reason: JSON.stringify({
          revision,
          confirmationId: confirmation?.id,
          confirmedAt: confirmation?.at,
          evidence: confirmed,
        }),
        result: "success",
        scopes: zone ? zoneScopes([zone]) : ["zone:" + confirmed.zoneId],
      });
    }
  } else if (decision === "approve") {
    if (!("sessionHash" in actor)) return { status: 403 } as const;
    const author = await isChangeSetAuthor(trx, setId, actor.id);
    const covered = eligible.filter((r) => r.level !== "four-eyes" || !author);
    audited = covered.map((r) => r.scope);
    if (!covered.length) return { status: 403 } as const;
    const state = await handoverState(
      trx,
      tenant,
      setId,
      revision,
      grants,
      "approver",
      readWriters,
      new Set(covered.map((r) => r.scope)),
    );
    const confirmation = await boundHandover(trx, setId);
    const displayedId = expected
      ? expected.handoverConfirmationId
      : handoverConfirmationId;
    const coveredConfirmation = confirmation && state.evidence.length > 0;
    const staleId =
      coveredConfirmation || displayedId
        ? !confirmation?.id || confirmation.id !== displayedId
        : false;
    const staleEvidence = confirmation
      ? state.evidence.some(
          (entry) =>
            !isDeepStrictEqual(
              JSON.parse(JSON.stringify(entry)),
              confirmation.evidence.find((e) => e.zoneId === entry.zoneId),
            ),
        ) ||
        (state.evidence.length > 0 && confirmation.revision !== revision)
      : state.required;
    const currentGrants = await sessionGrants(trx, tenant, actor, true);
    if (
      state.restricted ||
      covered.some((entry) => !hasRole(currentGrants, "approver", entry.path))
    )
      return { status: 403 } as const;
    if (staleId || staleEvidence)
      return {
        status: 409,
        body: { reason: "writerHandoverChanged" },
      } as const;
    if (!set.result) return { status: 409 } as const;
    const seenPreview = await reviewedProjection(
      trx,
      tenant,
      actor.id,
      setId,
      revision,
      set.result,
      coverageFromGrants(currentGrants),
    );
    if (seenPreview.status !== "ready") return { status: 409 } as const;
    const snapshot = JSON.stringify(seenPreview);
    const digest = createHash("sha256").update(snapshot).digest("hex");
    const viewKey = approvalViewKey(
      actor.id,
      setId,
      revision,
      digest,
      set.submissionVersion,
      set.description,
      set.ticket,
      covered,
    );
    if (!expected && displayedPreviewKey !== viewKey)
      return { status: 409, body: { reason: "previewChanged" } } as const;
    const artifactKey = createHash("sha256")
      .update(
        JSON.stringify([
          viewKey,
          covered,
          ...(displayedId ? [displayedId] : []),
        ]),
      )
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
      return {
        status: 428,
        intent: {
          setId,
          revision,
          artifactKey,
          ...(displayedId && { handoverConfirmationId: displayedId }),
        },
      } as const;
    await sql`insert into approved_preview(set_id,revision,digest,result) values(${setId},${revision},${digest},${snapshot}::jsonb) on conflict do nothing`.execute(
      trx,
    );
    for (const r of handoverApprovalArtifacts(
      covered,
      revision,
      confirmation,
    )) {
      await sql`update change_set_approval set invalidated_at=clock_timestamp() where set_id=${setId} and scope=${r.scope} and approver_id=${actor.id} and invalidated_at is null and
        (revision<>${revision} or artifact<>${JSON.stringify(r.artifact)}::jsonb or preview_digest is distinct from ${digest}
        or seen->>'description' is distinct from ${set.description} or seen->>'ticket' is distinct from ${set.ticket})`.execute(
        trx,
      );
      const seen = {
        zone: r.zone,
        rules: r.rules,
        content: r.content,
        description: set.description,
        ticket: set.ticket,
      };
      await sql`insert into change_set_approval(set_id,revision,scope,approver_id,artifact,seen,preview_digest) values(${setId},${revision},${r.scope},${actor.id},${JSON.stringify(r.artifact)}::jsonb,${JSON.stringify(seen)}::jsonb,${digest}) on conflict do nothing`.execute(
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
    const withdrawn = await sql<{
      scope: string;
    }>`update change_set_approval set invalidated_at=clock_timestamp() where set_id=${setId} and approver_id=${actor.id} and invalidated_at is null returning scope`.execute(
      trx,
    );
    if (!withdrawn.rows.length) return { status: 403 } as const;
    audited = withdrawn.rows.map(({ scope }) => scope);
    if (
      (await missingApprovals(trx, tenant, setId, revision, requirements))
        .length
    )
      await sql`delete from scheduled_commit where set_id=${setId}`.execute(
        trx,
      );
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
    scopes: audited,
  });
  return { status: 204 } as const;
}

// A failed translation has no Approval requirements. Its stored Preview identifies
// the NSGs whose editors can inspect the failure while Policy is still pending.
export const inventoryValidationReview = sql<boolean>`s.owner_id='tool:inventory-adopt' and s.inventory_adopt is not null and p.result->>'reason'='validation'`;

export function canReviewInventoryValidation(
  grants: AccessGrant[],
  zones: DraftInput["baseline"]["zones"],
  findings: readonly Finding[],
) {
  const editors = coverageFromGrants(
    grants.filter((g) => atLeast(g.role, "editor")),
  );
  if (editors.instance) return true;
  const failed = new Set(
    findings
      .filter((f) => f.severity === "error")
      .map((f) => f.managedNsgId.toLowerCase()),
  );
  return zones.some(
    (z) => failed.has(z.managedNsgId.toLowerCase()) && editors.canReadZone(z),
  );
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
  return (await submittedReviewReport(trx, tenant, actor, access)).reviews;
}

export async function submittedReviewReport(
  trx: Db,
  tenant: string,
  actor: AccessActor,
  access: CoverageAccess,
  includeAllStates = false,
) {
  const { rows } = await sql<{
    id: string;
    revision: number;
    owner_id: string;
    participant: boolean;
    hasPreview: boolean;
    ready: boolean | null;
    blocked: boolean;
    validation: Finding[] | null;
    closing_path: boolean;
    policy_review: {
      revision: number;
      findings: (import("@nsgfw/model/environments").PolicyFinding & {
        resourceId: string;
        ruleId?: string | null;
      })[];
      unverifiedDeletes: string[];
    } | null;
    base: number;
    description: string;
    policyPending: boolean;
    memberWrites: ResourceWrite[] | null;
  }>`select s.id,s.revision,s.owner_id,s.base_version as base,s.description,u.policy_review,u.policy_pending as "policyPending",
      (select jsonb_agg(w) from jsonb_array_elements(p.result#>'{plan,writes}') w where w->>'kind' in ('createAsg','deleteAsg','updateNic')) as "memberWrites",
      p.set_id is not null as "hasPreview",
      p.summary->>'status'='ready' and not exists(select from rebase_conflict c where c.set_id=s.id and c.resolved_revision is null) as ready,
      coalesce(p.summary->>'status'='blocked',false) as blocked,
      case when ${inventoryValidationReview} then p.summary->'limits' end as validation,
      coalesce(p.result#>>'{toolPaths,hold}'='closingToolPath',false) as closing_path,
      (s.owner_id=${actor.id} or exists(select from change_set_coeditor e where e.set_id=s.id and e.editor_id=lower(${actor.id}))) as participant
      from change_set s join change_set_submission u on u.set_id=s.id and u.revision=s.revision
      left join change_set_preview p on (p.set_id,p.revision)=(s.id,s.revision)
      where (not u.policy_pending or s.retranslation_engine is not null or (${inventoryValidationReview})) and s.tenant_id=${tenant} and not s.discarded and (s.retranslation_engine is null or s.retranslation_engine=${engineVersion}) and not exists(select from version_commit v where v.set_id=s.id) order by u.submitted_at,s.id`.execute(
    trx,
  );
  const result = [];
  const states = new Map<string, "submitted" | "approved">();
  for (const row of rows) {
    const source = await loadPreviewSource(trx, {
      set_id: row.id,
      revision: row.revision,
    });
    if (!source) continue;
    const reviewValidation =
      !!row.validation &&
      canReviewInventoryValidation(
        access.grants,
        source.base.zones,
        row.validation,
      );
    const compiled = row.validation ? null : compileReview(source);
    const blocked = row.blocked || !compiled;
    const requirements = compiled
      ? await approvalRequirements(
          trx,
          tenant,
          compiled.draft,
          compiled.translation,
        )
      : [];
    const eligible = requirements.filter(
      (r) => r.level !== "none" && hasRole(access.grants, "approver", r.path),
    );
    const manual =
      row.owner_id === "tool:inventory-adopt" && row.closing_path
        ? requirements
        : requirements.filter((r) => r.level === "none");
    const canClaim =
      manual.length > 0 &&
      manual.every((r) => hasRole(access.grants, "editor", r.path)) &&
      (row.owner_id === "tool:rule-expiry" ||
        (row.owner_id === "tool:inventory-adopt" &&
          !("kind" in actor && actor.kind === "servicePrincipal") &&
          (await validInventoryProposal(trx, tenant, row.id))));
    const retranslation = row.owner_id === "tool:retranslation";
    const manualCommit =
      retranslation &&
      !("kind" in actor && actor.kind === "servicePrincipal") &&
      manual.length > 0 &&
      manual.every((r) => hasRole(access.grants, "editor", r.path));
    const admin =
      retranslation &&
      requirements.some((r) => hasRole(access.grants, "admin", r.path));
    const visibleReview =
      row.participant ||
      reviewValidation ||
      eligible.length > 0 ||
      canClaim ||
      manualCommit ||
      admin;
    if (!visibleReview && !includeAllStates) continue;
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
    const state =
      blocked || row.policyPending || missing.length ? "submitted" : "approved";
    if (includeAllStates) states.set(row.id, state);
    if (!visibleReview) continue;
    const author = await isChangeSetAuthor(trx, row.id, actor.id);
    const reviewZones = compiled
      ? [...compiled.draft.baseline.zones, ...compiled.draft.candidate.zones]
      : [];
    const readableZones = reviewZones.filter((z) => access.canReadZone(z));
    const visibleResources = new Set(
      readableZones.flatMap((z) => [
        z.managedNsgId.toLowerCase(),
        z.subnetId.toLowerCase(),
      ]),
    );
    if (compiled && row.memberWrites)
      for (const w of visibleMemberWrites(
        row.memberWrites,
        access,
        readableZones.map((z) => ({ vnetId: z.vnetId, prefixes: z.prefixes })),
        reviewZones
          .filter((z) => !access.canReadZone(z))
          .map((z) => ({
            vnetId: z.vnetId,
            prefixes: [...z.prefixes, ...z.settings.extraPrefixes],
          })),
      ))
        visibleResources.add(w.resourceId.toLowerCase());
    const visibleResource = (id: string) =>
      access.instance || visibleResources.has(id.toLowerCase());
    const canWaive =
      "sessionHash" in actor &&
      row.hasPreview &&
      !row.policyPending &&
      administers(access.grants, requirements);
    const waivers = (await precheckWaivers(trx, row.id)).filter((w) =>
      visibleResource(w.resourceId),
    );
    const waived = coveringWaivers(row.policy_review?.findings ?? [], waivers);
    const ready = row.ready === true && !blocked && !row.policyPending;
    result.push({
      waitingForApproval:
        ready &&
        "sessionHash" in actor &&
        eligible.some(
          (r) =>
            missing.includes(r.scope) && (r.level !== "four-eyes" || !author),
        ),
      waitingForCommit:
        ready &&
        row.participant &&
        !missing.length &&
        hasRole(access.grants, "editor") &&
        missingCommitEditorScopes(requirements, access.grants).length === 0,
      id: row.id,
      revision: row.revision,
      ...(row.policy_review && {
        policy: {
          revision: row.policy_review.revision,
          findings: row.policy_review.findings
            .filter((f) => visibleResource(f.resourceId))
            .map((f) => {
              const waiver = waived.get(findingKey(f));
              return {
                ...readableFinding(f, { full: access.instance, canWaive }),
                ...(waiver && {
                  waiver: {
                    reason: waiver.reason,
                    grantedBy: waiver.grantedBy,
                    grantedAt: waiver.grantedAt,
                  },
                }),
              };
            }),
          unverifiedDeletes:
            row.policy_review.unverifiedDeletes.filter(visibleResource),
        },
      }),
      ...(waivers.length && {
        waivers: waivers.map((w) =>
          readableWaiver(w, { full: access.instance, canWaive }),
        ),
      }),
      ...(row.owner_id === "tool:inventory-adopt" && {
        claimKind: "inventoryAdopt" as const,
      }),
      ...(retranslation && { retranslation: true }),
      ...(row.policyPending && { policyPending: true }),
      ...(reviewValidation && { validationBlocked: true }),
      ...(manualCommit &&
        ready &&
        !missing.length && {
          proposalCommit: {
            token: JSON.stringify([row.id, row.base]),
            description: row.description,
          },
        }),
      canClaim,
      readyToClaim: canClaim && ready && !missing.length,
      canReview:
        row.hasPreview &&
        (row.participant ||
          eligible.length > 0 ||
          manualCommit ||
          admin ||
          reviewValidation),
      state,
      canApprove:
        "sessionHash" in actor &&
        row.hasPreview &&
        !blocked &&
        !row.policyPending &&
        eligible.some((r) => r.level !== "four-eyes" || !author),
      canReject:
        !retranslation &&
        eligible.some((r) => hasRole(access.grants, "approver", r.path)),
      canWaive,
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
  return { reviews: result, states };
}

/** The caller holds the Change set lock and has not advanced the revision. */
export async function reviewFolderEdit(
  db: Db,
  tenant: string,
  actor: AccessActor,
  grants: AccessGrant[],
  set: { id: string; revision: number },
  rules: Rule[],
  moved: Rule[],
  reader?: ReadWriterEvidence,
): Promise<{
  layoutOnly: boolean;
  retain: boolean;
  evidence?: HandoverEvidence[];
  forbidden?: true;
}> {
  const reset = { layoutOnly: !moved.length, retain: false };
  const submission = (
    await sql<{ handover: StoredHandover | null }>`
    select handover from change_set_submission where set_id=${set.id}
      and revision=${set.revision} and not policy_pending for update
  `.execute(db)
  ).rows[0];
  const scheduled =
    !submission &&
    (await sql`select from scheduled_commit where set_id=${set.id}`.execute(db))
      .rows.length > 0;
  if (!moved.length && !submission && !scheduled) return reset;
  const source = await loadPreviewSource(db, {
    set_id: set.id,
    revision: set.revision,
  });
  if (!source) return reset;
  const before = materializePreview(source);
  const moves = moved.map(({ id, name }, index): PreviewEdit => ({
    kind: "rule",
    verb: "move",
    revision: set.revision + index + 1,
    id,
    name,
  }));
  const candidate = { ...before.candidate, rules };
  let original: ReturnType<typeof translateDraft>;
  try {
    original = translateDraft(before);
    if (moves.length) {
      const reordered = translateDraft({
        ...before,
        candidate,
        edits: [...before.edits, ...moves],
      });
      if (
        !isDeepStrictEqual(
          versionWriteState(original.snapshot),
          versionWriteState(reordered.snapshot),
        )
      )
        return reset;
    }
  } catch (error) {
    if (error instanceof TranslationValidationError) return reset;
    throw error;
  }
  const layoutOnly = { layoutOnly: true, retain: false };
  if (!submission && !scheduled) return layoutOnly;
  const after = {
    ...before,
    candidate,
    edits: [
      ...before.edits,
      ...moves.map((move) => ({ ...move, layoutOnly: true as const })),
    ],
  };
  const next = translateDraft(after);
  const stored = (
    await sql<{
      preview: Extract<
        import("@nsgfw/engine").DraftPreview,
        { status: "ready" }
      >["preview"];
    }>`select result->'preview' as preview
    from change_set_preview where set_id=${set.id} and revision=${set.revision}
      and summary->>'status'='ready'`.execute(db)
  ).rows[0];
  const computed = computeDraftPreview(before, original);
  // A rebased revision may not have its stored Preview yet. The Approval
  // artifacts below are still checked against this fresh translation.
  if (
    computed.status !== "ready" ||
    (stored &&
      !isDeepStrictEqual(
        storedPreview(stored.preview),
        JSON.parse(JSON.stringify(computed.preview)) as unknown,
      ))
  )
    return layoutOnly;
  const requirements = await approvalRequirements(db, tenant, before, original);
  const updated = await approvalRequirements(db, tenant, after, next);
  if (!isDeepStrictEqual(requirements, updated)) return layoutOnly;
  const artifacts = Object.fromEntries(
    handoverApprovalArtifacts(
      updated,
      set.revision,
      submission?.handover ?? null,
    ).map(({ scope, artifact }) => [scope, artifact]),
  );
  const mismatched =
    await sql`select from change_set_approval where set_id=${set.id}
    and invalidated_at is null and artifact is distinct from (${JSON.stringify(artifacts)}::jsonb -> scope)`.execute(
      db,
    );
  if (mismatched.rows.length) return layoutOnly;
  const state = await handoverState(
    db,
    tenant,
    set.id,
    set.revision,
    grants,
    "editor",
    reader,
  );
  const refreshed = await sessionGrants(db, tenant, actor);
  if (!hasRole(refreshed, "editor")) return { ...layoutOnly, forbidden: true };
  if (
    state.restricted ||
    state.paths.some((path) => !hasRole(refreshed, "editor", path)) ||
    !handoverMatches(state, submission?.handover ?? null, set.revision)
  )
    return layoutOnly;
  if (submission?.handover) {
    if (!isDeepStrictEqual(submission.handover.evidence, state.evidence))
      return layoutOnly;
    return { layoutOnly: true, retain: true, evidence: state.evidence };
  }
  // A 033 submission without a confirmation has no bound evidence to compare.
  return { layoutOnly: true, retain: state.evidence.length === 0 };
}

// Match the Preview worker's invalidInputs boundary around pure replay and
// translation. Database errors still abort the surrounding publication.
export function compileReview(
  source: NonNullable<Awaited<ReturnType<typeof loadPreviewSource>>>,
): {
  draft: DraftInput;
  translation: ReturnType<typeof translateDraft>;
} | null {
  try {
    const draft = materializePreview(source);
    return { draft, translation: translateDraft(draft) };
  } catch {
    return null;
  }
}

export async function invalidateRebasedApprovals(
  db: Db,
  tenant: string,
  setId: string,
  revision: number,
  record: (event: AuditEvent) => void,
) {
  const active =
    await sql`select from change_set_approval where set_id=${setId} and invalidated_at is null union all select from scheduled_commit where set_id=${setId} limit 1`.execute(
      db,
    );
  if (!active.rows.length) return;
  const source = await loadPreviewSource(db, { set_id: setId, revision });
  if (!source) return;
  const compiled = compileReview(source);
  let requirements: Requirements = [];
  let ready = false;
  if (compiled) {
    const { draft, translation } = compiled;
    let preview;
    try {
      preview = computeDraftPreview(draft, translation);
    } catch {
      /* invalidInputs in the Preview worker */
    }
    if (preview) {
      requirements = await approvalRequirements(db, tenant, draft, translation);
      ready = preview.status === "ready";
      if (preview.status === "blocked") {
        const resources = new Set(
          "resources" in preview
            ? preview.resources.map((id) => id.toLowerCase())
            : [],
        );
        requirements = requirements.filter(
          ({ zone }) =>
            resources.size > 0 &&
            zone &&
            ![zone.subnetId, zone.managedNsgId].some((id) =>
              resources.has(id.toLowerCase()),
            ),
        );
      }
    }
  }
  const evidence = Object.fromEntries(
    handoverApprovalArtifacts(
      requirements,
      revision,
      await boundHandover(db, setId),
    ).map((r) => [r.scope, r.artifact]),
  );
  const content = Object.fromEntries(
    requirements.map((r) => [r.scope, r.content]),
  );
  await sql`update change_set_approval set invalidated_at=clock_timestamp() where set_id=${setId} and invalidated_at is null and
    (coalesce(seen->'content',legacy_content) is null or
     coalesce(seen->'content',legacy_content) is distinct from (${JSON.stringify(content)}::jsonb -> scope) or
     (artifact->'handoverConfirmationId') is distinct from (${JSON.stringify(evidence)}::jsonb -> scope -> 'handoverConfirmationId'))`.execute(
    db,
  );
  const schedule = (
    await sql<ScheduledActor & { owner: string }>`
      select q.id as "scheduleId",q.actor_id as id,q.actor_name as name,q.actor_kind as kind,s.owner_id as owner
      from scheduled_commit q join change_set s on s.id=q.set_id where q.set_id=${setId}`.execute(
      db,
    )
  ).rows[0];
  if (!schedule) return;
  const { owner, ...actor } = schedule;
  const missing = await missingApprovals(
    db,
    tenant,
    setId,
    revision,
    requirements,
  );
  if (ready && !missing.length) return;
  await failSchedule(
    db,
    tenant,
    actor,
    setId,
    owner,
    missing.length ? "approvalRequired" : "previewRequired",
    record,
  );
}
