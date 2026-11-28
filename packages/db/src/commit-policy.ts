import type { Kysely } from "kysely";
import type { Database } from "./index.js";

export type ApprovalLevel = "none" | "approver" | "four-eyes";
export async function approvalLevel(
  db: Kysely<Database>,
  lock = false,
): Promise<ApprovalLevel> {
  const query = db
    .selectFrom("instance_commit_policy")
    .select("approval_level")
    .where("singleton", "=", true);
  return (await (lock ? query.forUpdate() : query).executeTakeFirstOrThrow())
    .approval_level;
}
