import { pendingEmergencyReviews } from "./emergency-reviews.js";
import { submittedReviews } from "./approval-review.js";
import { visibleRejections } from "./review-rejections.js";
import type { AccessActor } from "./access.js";
import { scopedRead } from "./coverage-access.js";
import type { Database } from "./index.js";
import type { Kysely } from "kysely";
import { waitingExpiryProposals } from "./rule-expiry.js";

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
      const actionable = new Set(expiry.map((row) => row.id));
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
      return [
        ...expiry,
        ...inventory.map(({ id }) => ({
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
        ...rejections.map(({ id, revision, reason }) => ({
          id,
          revision,
          kind: "rejection" as const,
          reason,
        })),
        ...reviews
          .filter(
            (row) =>
              !actionable.has(row.id) &&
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
