import { createHash } from "node:crypto";
import type { Kysely } from "kysely";
import { sql } from "kysely";
import { hasRole } from "@nsgfw/model/access";
import { translateDraft, type DraftInput } from "@nsgfw/engine";
import type { Database } from "./index.js";
import {
  committedZonePath,
  scopeNodes,
  zonePath,
  sessionGrants,
} from "./access.js";
import { isChangeSetAuthor } from "./change-sets.js";
import {
  scopeApprovalLevels,
  effectiveApprovalLevel,
} from "./scoped-approval.js";

type Db = Kysely<Database>;
export type Requirements = {
  scope: string;
  path: string[];
  level: import("./commit-policy.js").ApprovalLevel;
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
    const path = previous
      ? committedZonePath(nodes, previous)
      : zonePath(
          nodes,
          id,
          draft.candidate.zones.find((z) => z.id === id),
        );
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
      scope: "zone:" + id,
      path,
      level: effectiveApprovalLevel(levels, path),
      artifact: { inbound: content("inbound"), outbound: content("outbound") },
    };
  });
}

export async function missingApprovals(
  db: Db,
  tenant: string,
  setId: string,
  revision: number,
  requirements: Requirements,
) {
  const required = requirements.filter((r) => r.level !== "none");
  const missing = [];
  for (const item of required) {
    const { rows } = await sql<{
      id: string;
    }>`select a.approver_id as id from change_set_approval a join change_set_submission s using(set_id)
      where s.set_id=${setId} and s.revision=${revision} and a.scope=${item.scope} and a.invalidated_at is null and a.artifact=${JSON.stringify(item.artifact)}::jsonb`.execute(
      db,
    );
    let covered = false;
    for (const { id } of rows) {
      if (
        item.level === "four-eyes" &&
        (await isChangeSetAuthor(db, setId, id))
      )
        continue;
      const grants = await sql<
        import("@nsgfw/model/access").AccessGrant
      >`select scope,role from scope_assignment where tenant_id=${tenant} and kind='user' and principal_id::text=lower(${id})`.execute(
        db,
      );
      if (hasRole(grants.rows, "approver", item.path)) {
        covered = true;
        break;
      }
      const sessions = await sql<{
        hash: string;
      }>`select session_hash as hash from auth_session where tenant_id=${tenant} and object_id=${id} and least(expires_at,idle_until)>clock_timestamp() order by session_hash`.execute(
        db,
      );
      for (const { hash } of sessions.rows) {
        if (
          hasRole(
            await sessionGrants(db, tenant, { id, sessionHash: hash }),
            "approver",
            item.path,
          )
        ) {
          covered = true;
          break;
        }
      }
      if (covered) break;
    }
    if (!covered) missing.push(item.scope);
  }
  return missing;
}

import { auditTransaction, type AuditEvent } from "./audit-log.js";
import { lockAccess } from "./access.js";
import { loadPreviewSource, materializePreview } from "./draft-previews.js";
import { computeDraftPreview } from "@nsgfw/engine";
import type { Transaction } from "kysely";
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
) {
  return auditTransaction(db, async (trx, record) => {
    await lockAccess(trx, true);
    return applyReview(
      trx,
      record,
      tenant,
      actor,
      setId,
      revision,
      decision,
      comment,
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
) {
  const {
    rows: [set],
  } = await sql<{
    owner_id: string;
    revision: number;
    description: string;
    submissionVersion: string | null;
    pathHold:string|null; submitted: boolean;
    ready: boolean;
  }>`select s.owner_id,s.revision,s.description,(select u.xmin::text from change_set_submission u where u.set_id=s.id) as "submissionVersion",
    (select p.result #>> '{toolPaths,hold}' from change_set_preview p where p.set_id=s.id and p.revision=s.revision) as "pathHold",
    exists(select from change_set_submission where set_id=s.id and revision=s.revision) as submitted,
    exists(select from change_set_preview p where p.set_id=s.id and p.revision=s.revision and p.summary->>'status'='ready') as ready
    from change_set s where s.id=${setId} and s.tenant_id=${tenant} and not s.discarded
    and not exists(select from version_commit c where c.set_id=s.id) for update`.execute(
    trx,
  );
  const grants = await sessionGrants(trx, tenant, actor);
  if (!set || !hasRole(grants, decision === "submit" ? "editor" : "approver"))
    return { status: 403 } as const;
  if (decision === "submit" && set.owner_id !== actor.id)
    return { status: 403 } as const;
  if (
    set.revision !== revision ||
    (decision === "submit" ? set.submitted : !set.submitted)
  )
    return { status: 409 } as const;
  if (
    !set.ready ||
    (
      await sql`select from rebase_conflict where set_id=${setId} and resolved_revision is null limit 1`.execute(
        trx,
      )
    ).rows.length
  )
    return { status: 409 } as const;
  const source = await loadPreviewSource(trx, { set_id: setId, revision });
  if (!source) return { status: 409 } as const;
  const draft = materializePreview(source),
    translation = translateDraft(draft);
  if (computeDraftPreview(draft, translation).status !== "ready")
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
  if (decision === "submit") {
    if (!set.description.trim() || (set.pathHold && (set.pathHold!=="closingToolPath" || !comment.trim()))) return { status: 409 } as const;
    await sql`insert into change_set_submission(set_id,revision,submitted_by) values(${setId},${revision},${actor.id}) on conflict(set_id) do update set revision=excluded.revision,submitted_by=excluded.submitted_by,submitted_at=clock_timestamp()`.execute(
      trx,
    );
  } else if (decision === "approve") {
    if (!("sessionHash" in actor)) return { status: 403 } as const;
    const author = await isChangeSetAuthor(trx, setId, actor.id);
    const covered = eligible.filter((r) => r.level !== "four-eyes" || !author);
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
    scopes: (decision === "submit" ? requirements : eligible).map(
      (r) => r.scope,
    ),
  });
  return { status: 204 } as const;
}

import { scopedRead } from "./coverage-access.js";
import type { AccessActor } from "./access.js";
export function reviewInbox(
  db: Db,
  tenant: string,
  actor: AccessActor,
  onlySet?: string,
) {
  return scopedRead(db, tenant, actor, "viewer", async (trx, access) => {
    const { rows } = await sql<{
      id: string;
      revision: number;
      owner_id: string;
      participant: boolean;
    }>`select s.id,s.revision,s.owner_id,
      (s.owner_id=${actor.id} or exists(select from change_set_coeditor e where e.set_id=s.id and e.editor_id=lower(${actor.id}))) as participant
      from change_set s join change_set_submission u on u.set_id=s.id and u.revision=s.revision
      where s.tenant_id=${tenant} and (${onlySet ?? null}::uuid is null or s.id=${onlySet ?? null}::uuid) and not s.discarded and not exists(select from version_commit v where v.set_id=s.id) order by u.submitted_at,s.id`.execute(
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
      if (!row.participant && !eligible.length) continue;
      const missing = await missingApprovals(
        trx,
        tenant,
        row.id,
        row.revision,
        requirements,
      );
      const author = await isChangeSetAuthor(trx, row.id, actor.id);
      result.push({
        id: row.id,
        revision: row.revision,
        state: missing.length ? "submitted" : "approved",
        canApprove: eligible.some((r) => r.level !== "four-eyes" || !author),
        canReject: eligible.length > 0,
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
            level: r.level,
            missing: missing.includes(r.scope),
          })),
      });
    }
    return result;
  });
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
