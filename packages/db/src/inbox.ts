import { escalatedToolSets } from "./change-sets.js";
import { pendingEmergencyReviews } from "./emergency-reviews.js";
import { submittedReviews } from "./approval-review.js";
import { visibleRejections } from "./review-rejections.js";
import type { AccessActor } from "./access.js";
import { hasRole } from "@nsgfw/model/access";
import { scopedRead } from "./coverage-access.js";
import type { Database } from "./index.js";
import { sql, type Kysely } from "kysely";
import {
  currentExpiryNoticesFor,
  waitingExpiryProposals,
} from "./rule-expiry.js";
import { failedDeploymentsFor } from "./deployment-views.js";
import { driftAlertsFor } from "./drift.js";

export function personalInbox(
  db: Kysely<Database>,
  tenant: string,
  actor: AccessActor,
) {
  return scopedRead(
    db,
    tenant,
    actor,
    "viewer",
    async (trx, access) => {
      const reviews = await submittedReviews(trx, tenant, actor, access);
      const ready = new Set(
        reviews.filter((row) => row.readyToClaim).map((row) => row.id),
      );
      const inventory = reviews.filter(
        (row) => row.claimKind === "inventoryAdopt" && row.readyToClaim,
      );
      const expiry = await waitingExpiryProposals(
        trx,
        tenant,
        access.grants,
        ready,
      );
      const escalated =
        "sessionHash" in actor
          ? await escalatedToolSets(trx, tenant, access.grants)
          : [];
      const moderated = new Set(escalated.map((row) => row.id));
      const actionable = new Set([
        ...expiry.map((row) => row.id),
        ...moderated,
      ]);
      const rejections = await visibleRejections(
        trx,
        { tenant, id: actor.id },
        access.grants,
      );
      const afterwards = await pendingEmergencyReviews(
        trx,
        tenant,
        actor,
        access.grants,
      );
      const handovers = hasRole(access.grants, "editor")
        ? (
            await sql<{ id: string }>`
        select s.id from change_set s cross join lateral (
          select id from audit_entry where "setId"=s.id and "tenantId"=s.tenant_id
            and action='handOverChangeSet' and result='success' order by id desc limit 1
        ) handover
        where s.tenant_id=${tenant} and s.owner_id=${actor.id} and not s.discarded
          and not exists(select from version_commit v where v.set_id=s.id)
          and not exists(select from current_change_set c where c.tenant_id=s.tenant_id
            and c.owner_id=s.owner_id and c.set_id=s.id)
          and not exists(select from audit_entry where "setId"=s.id and "actorId"=s.owner_id
            and action='selectChangeSet' and result='success' and id>handover.id)
        order by handover.id desc`.execute(trx)
          ).rows
        : [];
      return [
        ...(
          await failedDeploymentsFor(trx, tenant, access.grants, actor.id)
        ).map((row) => ({
          kind: "deploymentFailed" as const,
          id: row.environmentId + "/" + String(row.version),
          ...row,
        })),
        ...(await driftAlertsFor(trx, tenant, access.grants)).map((row) => ({
          kind: "newDrift" as const,
          id: row.environmentId + "/" + row.resourceId,
          ...row,
        })),
        ...(await currentExpiryNoticesFor(trx, tenant, actor, access)).map(
          (row) => ({
            kind: "expiryNotice" as const,
            id: JSON.stringify([row.ruleId, row.expiryDate, row.kind]),
            ruleId: row.ruleId,
            expiryDate: row.expiryDate,
            notice: row.kind,
            ...(row.reason !== null && { reason: row.reason }),
          }),
        ),
        ...escalated.map(({ id, producer }) => ({
          id,
          producer,
          kind: "toolEscalated" as const,
        })),
        ...handovers
          .filter(({ id }) => !moderated.has(id))
          .map(({ id }) => ({ id, kind: "handover" as const })),
        ...expiry,
        ...inventory
          .filter(({ id }) => !moderated.has(id))
          .map(({ id }) => ({
            id,
            kind: "inventoryAdopt" as const,
            canTakeOver: true,
          })),
        ...afterwards
          .filter(
            ({ review }) =>
              "sessionHash" in actor &&
              (!review.retranslationCarry || review.approvable.length > 0),
          )
          .map(({ id, review }) => ({
            id,
            kind: "postCommit" as const,
            review,
          })),
        ...rejections
          .filter(({ id }) => !moderated.has(id))
          .map(({ id, revision, reason }) => ({
            id,
            revision,
            kind: "rejection" as const,
            reason,
          })),
        ...reviews
          .filter(
            (row) =>
              !actionable.has(row.id) &&
              !handovers.some((handover) => handover.id === row.id) &&
              (row.waitingForApproval ||
                row.waitingForCommit ||
                row.proposalCommit),
          )
          .map(({ id, revision, waitingForApproval, proposalCommit }) => ({
            id,
            revision,
            kind: waitingForApproval
              ? ("approval" as const)
              : proposalCommit
                ? ("proposalCommit" as const)
                : ("commit" as const),
          })),
      ];
    },
    { currentMembership: true },
  );
}
