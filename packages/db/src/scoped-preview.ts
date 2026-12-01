import { projectPreview, reviewedProjection } from "./preview-projection.js";
import { folderOperations } from "./folder-layout.js";
import {
  approvalRequirements,
  approvalViewKey,
  canReviewInventoryValidation,
  inventoryValidationReview,
  type Requirements,
} from "./approval-review.js";
import {
  armSecurityRules,
  expandPreviewNsgs,
  translateDraft,
  previewSummary,
  type DraftPreview,
  type previewResources,
} from "@nsgfw/engine";
import { hasRole } from "@nsgfw/model/access";
import { type Zone } from "@nsgfw/model";
import { sql, type Kysely } from "kysely";
import { createHash } from "node:crypto";

import { isChangeSetAuthor } from "./change-sets.js";
import { visibleDraftEdits } from "./draft-visibility.js";
import { readConflicts } from "./conflict-resolution.js";
import { visibleRejections } from "./review-rejections.js";
import {
  sessionGrants,
  missingEditorScopes,
  type AccessActor,
} from "./access.js";
import { scopedRead } from "./coverage-access.js";
import {
  currentPreview,
  readDraftPreview,
  loadPreviewSource,
  materializePreview,
} from "./draft-previews.js";
import type { Database } from "./index.js";

type Db = Kysely<Database>;

type ReadyPreview = Extract<DraftPreview, { status: "ready" }>["preview"];
/** The part of a Preview an Approval scope compares, with every address
 * list in its row. */
export function scopePreview(
  p: ReadyPreview,
  zone: Requirements[number]["zone"],
  scope: string,
): Pick<ReturnType<typeof previewResources>, "nsgs" | "associations"> {
  if (!zone && scope !== "instance") return { nsgs: [], associations: [] };
  return {
    nsgs: expandPreviewNsgs({
      ...p,
      nsgs: p.nsgs.filter(
        (n) =>
          !zone ||
          n.managedNsgId.toLowerCase() === zone.managedNsgId.toLowerCase(),
      ),
    }),
    associations: p.associations.filter(
      (a) =>
        !zone ||
        ("after" in a ? a.after : a.before).subnetId.toLowerCase() ===
          zone.subnetId.toLowerCase(),
    ),
  };
}
interface ApprovalComparison {
  scope: string;
  revision: number;
  approver: string;
  at: string;
  legacyPreviewOnly?: boolean;
  before: object;
  after: object;
  beforePreview: ReturnType<typeof scopePreview>;
  afterPreview: ReturnType<typeof scopePreview>;
  beforeRules?: Requirements[number]["rules"];
  afterRules?: Requirements[number]["rules"];
  description?: string;
  ticket?: string;
  currentDescription: string;
  currentTicket: string;
}
export function personalPreview(
  db: Db,
  tenant: string,
  actor: AccessActor,
  setId: string,
  revision: number,
) {
  return scopedRead(
    db,
    tenant,
    actor,
    "viewer",
    async (trx, access) => {
      let row = await readDraftPreview(
        trx,
        tenant,
        actor.id,
        setId,
        revision,
        hasRole(access.grants, "editor"),
      );
      if (
        !row &&
        (hasRole(access.grants, "approver") || hasRole(access.grants, "editor"))
      ) {
        const submission = await sql<{
          id: string;
          revision: number;
          result: DraftPreview;
          inventoryValidation: boolean;
        }>`select s.id,s.revision,p.result,(${inventoryValidationReview}) as "inventoryValidation" from change_set s join change_set_submission u on u.set_id=s.id and u.revision=s.revision
        join change_set_preview p on p.set_id=s.id and p.revision=s.revision where (not u.policy_pending or s.retranslation_engine is not null or (${inventoryValidationReview})) and s.id=${setId} and s.tenant_id=${tenant} and not s.discarded and s.revision=${revision} and p.result is not null and not exists(select from version_commit where set_id=s.id)`.execute(
          trx,
        );
        const submitted = submission.rows[0];
        if (
          submitted?.inventoryValidation &&
          submitted.result.status === "blocked" &&
          submitted.result.reason === "validation"
        ) {
          const source = await loadPreviewSource(trx, {
            set_id: setId,
            revision,
          });
          if (
            source &&
            canReviewInventoryValidation(
              access.grants,
              source.base.zones,
              submitted.result.findings,
            )
          )
            row = submitted;
        } else if (
          submitted &&
          !(
            submitted.result.status === "blocked" &&
            (submitted.result.reason === "validation" ||
              submitted.result.reason === "invalidInputs")
          )
        ) {
          const source = await loadPreviewSource(trx, {
            set_id: setId,
            revision,
          });
          if (source) {
            const draft = materializePreview(source);
            const requirements = await approvalRequirements(
              trx,
              tenant,
              draft,
              translateDraft(draft),
            );
            if (
              (source.retranslationEngine &&
                (requirements.some((r) =>
                  hasRole(access.grants, "admin", r.path),
                ) ||
                  (requirements.some((r) => r.level === "none") &&
                    requirements
                      .filter((r) => r.level === "none")
                      .every((r) =>
                        hasRole(access.grants, "editor", r.path),
                      )))) ||
              requirements.some(
                (r) =>
                  r.level !== "none" &&
                  hasRole(access.grants, "approver", r.path),
              )
            )
              row = submitted;
          }
        }
      }
      if (!row) return;
      const artifact =
        row.result &&
        (await reviewedProjection(
          trx,
          tenant,
          actor.id,
          setId,
          revision,
          row.result,
          access,
        ));
      const metadata = (
        await sql<{
          description: string;
          ticket: string;
          submission: string | null;
        }>`select s.description,s.ticket,u.xmin::text as submission
      from change_set s left join change_set_submission u on u.set_id=s.id and u.revision=${revision} and not u.policy_pending where s.id=${setId}`.execute(
          trx,
        )
      ).rows[0];
      let approvalKey: string | undefined;
      const prior = await sql<{
        scope: string;
        revision: number;
        approver: string;
        at: string;
        digest: string | null;
        seen: {
          zone?: Zone;
          rules: Requirements[number]["rules"];
          description: string;
          ticket: string;
        } | null;
        artifact: object;
      }>`select distinct on(a.scope,a.revision,a.approver_id) a.scope,a.revision,a.approver_id as approver,a.approved_at::text as at,
      a.seen,a.preview_digest as digest,a.artifact-'handoverConfirmationId' as artifact
      from change_set_approval a
      join change_set_submission u on u.set_id=a.set_id and u.revision=${revision} and not u.policy_pending
      where a.set_id=${setId} and (a.revision<${revision} or a.invalidated_at is null)
      order by a.scope,a.revision,a.approver_id,a.approved_at desc,a.id desc`.execute(
        trx,
      );
      const changes: ApprovalComparison[] = [];
      if (
        metadata?.submission &&
        artifact?.status === "ready" &&
        (prior.rows.length || hasRole(access.grants, "approver"))
      ) {
        const source = await loadPreviewSource(trx, {
          set_id: setId,
          revision,
        });
        if (source) {
          const draft = materializePreview(source);
          const translation = translateDraft(draft);
          const requirements = await approvalRequirements(
            trx,
            tenant,
            draft,
            translation,
          );
          if (hasRole(access.grants, "approver")) {
            const author = await isChangeSetAuthor(trx, setId, actor.id);
            const covered = requirements.filter(
              (r) =>
                r.level !== "none" &&
                hasRole(access.grants, "approver", r.path) &&
                (!author || r.level !== "four-eyes"),
            );
            approvalKey = approvalViewKey(
              actor.id,
              setId,
              revision,
              createHash("sha256")
                .update(JSON.stringify(artifact))
                .digest("hex"),
              metadata.submission,
              metadata.description,
              metadata.ticket,
              covered,
            );
          }
          const views = new Map<string, DraftPreview>();
          for (const previous of prior.rows) {
            const r = requirements.find(
              (entry) => entry.scope === previous.scope,
            );
            const previousZone = previous.seen?.zone;
            const currentZone =
              r?.zone ??
              draft.candidate.zones.find(
                (z) => "zone:" + z.id === previous.scope,
              );
            if (
              (r && !hasRole(access.grants, "viewer", r.path)) ||
              (!r && !previousZone && !access.instance) ||
              (previousZone && !access.canReadZone(previousZone)) ||
              (currentZone && !access.canReadZone(currentZone))
            )
              continue;
            // Reproject the immutable revision with today's read Scope, then
            // expose only the Zone covered by this particular Approval.
            const key = previous.digest ?? String(previous.revision);
            let old = views.get(key);
            if (!old) {
              const snapshot = (
                await sql<{
                  result: DraftPreview;
                }>`select coalesce(v.result,p.result) as result from change_set_preview p
              left join approved_preview v on v.set_id=p.set_id and v.revision=p.revision and v.digest=${previous.digest}
              where p.set_id=${setId} and p.revision=${previous.revision}`.execute(
                  trx,
                )
              ).rows[0];
              if (!snapshot) continue;
              old = await projectPreview(
                trx,
                access,
                { tenant, id: actor.id },
                setId,
                previous.revision,
                snapshot.result,
              );
              views.set(key, old);
            }
            if (old.status !== "ready") continue;
            const beforePreview = scopePreview(
              old.preview,
              previousZone ?? currentZone,
              previous.scope,
            );
            const afterPreview = scopePreview(
              artifact.preview,
              currentZone,
              previous.scope,
            );
            const nsg =
              !r &&
              translation.snapshot.nsgs.find(
                (n) => "zone:" + n.zoneId === previous.scope,
              );
            changes.push({
              scope: previous.scope,
              revision: previous.revision,
              approver: previous.approver,
              at: previous.at,
              before: previous.seen || access.instance ? previous.artifact : {},
              after:
                previous.seen || access.instance ? (r?.artifact ?? {}) : {},
              ...(!previous.seen &&
                !access.instance && { legacyPreviewOnly: true }),
              beforePreview,
              afterPreview,
              ...(previous.seen && {
                beforeRules: previous.seen.rules,
                afterRules: r?.rules ?? (nsg ? armSecurityRules(nsg) : []),
                description: previous.seen.description,
                ticket: previous.seen.ticket,
              }),
              currentDescription: metadata.description,
              currentTicket: metadata.ticket,
            });
          }
        }
      }
      return {
        openAdoptZones: (
          await sql<{
            id: string;
            value: import("@nsgfw/model").Zone;
          }>`select distinct z.id,z.value from change_set s join inventory_poll p on s.id in (p.current_adopt,p.fallback_adopt) join rule_base_value z
        on z.kind='zone' and z.end_version is null and (s.inventory_adopt->'zones') ? z.id
        where s.tenant_id=${tenant} and not s.discarded and not exists(select from version_commit c where c.set_id=s.id) order by z.id`.execute(
            trx,
          )
        ).rows
          .filter((z) => access.canReadZone(z.value))
          .map((z) => ({ id: z.id, name: z.value.name })),
        ...(changes.length && { approvalChanges: changes }),
        setId,
        revision,
        artifact,
        ...(approvalKey && { approvalKey }),
      };
    },
    { currentMembership: true },
  );
}

export function personalPreviewSummary(
  db: Db,
  tenant: string,
  actor: AccessActor,
) {
  return scopedRead(db, tenant, actor, "viewer", async (trx, access) => {
    const current = await currentPreview(
      trx,
      tenant,
      actor.id,
      hasRole(access.grants, "editor"),
    );
    if (!current) return null;
    const row =
      current.summary && !hasRole(access.grants, "editor", ["instance"])
        ? await readDraftPreview(
            trx,
            tenant,
            actor.id,
            current.setId,
            current.revision,
            hasRole(access.grants, "editor"),
          )
        : null;
    const missing =
      current.affectedZoneIds &&
      (await missingEditorScopes(
        trx,
        tenant,
        access.grants,
        [
          ...new Set([
            ...current.affectedZoneIds,
            ...(row?.result && "imports" in row.result
              ? row.result.imports.map((entry) => entry.zoneId)
              : []),
          ]),
        ],
        current,
      ));
    if (missing?.length) {
      const source = await loadPreviewSource(trx, {
        set_id: current.setId,
        revision: current.revision,
      });
      if (source) {
        const draft = materializePreview(source);
        const required = await approvalRequirements(
          trx,
          tenant,
          draft,
          translateDraft(draft),
        );
        missing.splice(
          0,
          missing.length,
          ...required
            .filter(
              (r) =>
                r.level === "none" && !hasRole(access.grants, "editor", r.path),
            )
            .map((r) => r.scope),
        );
      }
    }
    const approval = (
      await sql<{ revision: number | null }>`select min(a.revision) as revision
      from change_set_approval a join change_set_submission s using(set_id)
      where a.set_id=${current.setId} and a.invalidated_at is null and s.revision=${current.revision}
        and a.revision < s.revision`.execute(trx)
    ).rows[0]?.revision;
    const folderEdits =
      approval == null
        ? []
        : (await folderOperations(trx, current.setId, current.revision)).filter(
            (op) => op.revision > approval,
          );
    const visible =
      folderEdits.length && !access.instance
        ? (
            await visibleDraftEdits(
              trx,
              access,
              { tenant, id: actor.id },
              {
                id: current.setId,
                base_version: current.base,
                revision: current.revision,
              },
            )
          ).visible
        : undefined;
    const [rejection] = await visibleRejections(
      trx,
      { tenant, id: actor.id },
      await sessionGrants(trx, tenant, actor, true),
      current.setId,
    );
    const result = {
      ...current,
      ...(rejection && { rejection: rejection.reason }),
      ...(folderEdits.length && {
        folderEditsSinceApproval: folderEdits
          .filter((op) => !visible || visible.has(op.revision))
          .map(({ revision, verb, name }) => ({ revision, verb, name })),
      }),
      ...(missing && { missingEditorScopes: missing }),
    };
    if (access.instance) return result;
    const conflicts = current.conflicts
      ? ((await readConflicts(trx, { tenant, id: actor.id }, access))?.conflicts
          .length ?? 0)
      : 0;
    const scoped = {
      ...result,
      scoped: true,
      conflicts,
      restrictedConflicts: conflicts < current.conflicts,
    };
    if (!current.summary) return { ...scoped, editCount: null };
    if (!row?.result) return null;
    const artifact = await projectPreview(
      trx,
      access,
      { tenant, id: actor.id },
      current.setId,
      current.revision,
      row.result,
    );
    // Changes to grants can change the projected artifact at the same draft revision.
    const reviewKey = createHash("sha256")
      .update(JSON.stringify(artifact))
      .digest("base64url");
    return {
      ...scoped,
      reviewKey,
      editCount: artifact.edits.length,
      affectedZoneIds:
        "preview" in artifact ? artifact.preview.affectedZoneIds : null,
      summary: previewSummary(artifact),
    };
  });
}
