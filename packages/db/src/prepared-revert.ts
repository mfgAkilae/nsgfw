import { sql } from "kysely";

export const revertPublisher = {
  automatic: true,
  id: "tool:emergency-revert",
  name: "Emergency Commit review",
} as const;

// The originating Change set owner can edit or submit the Revert normally.
// Worker authority ends when the tool's own submission is replaced or removed.
export const preparedRevert = sql`u.submitted_by='tool:emergency-revert' and
  exists(select from emergency_commit e where e.revert_id=s.id and e.version=s.history_version)
  and not exists(select from folder_operation f where f.set_id=s.id)`;
