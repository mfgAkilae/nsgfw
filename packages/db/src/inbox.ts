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
        reviews
          .filter((row) => row.canClaim && row.state === "approved")
          .map((row) => row.id),
      );
      const expiry = await waitingExpiryProposals(trx, tenant, actor, ready);
      const actionable = new Set(expiry.map((row) => row.id));
      const rejections = await visibleRejections(
        trx,
        { tenant, id: actor.id },
        access.grants,
      );
      return [
        ...expiry,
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
              (row.waitingForApproval || row.waitingForCommit),
          )
          .map(({ id, revision, waitingForApproval }) => ({
            id,
            revision,
            kind: waitingForApproval
              ? ("approval" as const)
              : ("commit" as const),
          })),
      ];
    },
    { currentMembership: true },
  );
}
