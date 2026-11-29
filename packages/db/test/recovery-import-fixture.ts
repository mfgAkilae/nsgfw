import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { sql } from "kysely";
import { openDatabase } from "../dist/index.js";
type Db = ReturnType<typeof openDatabase>;
export async function restrictedRecoveryApi(
  db: Db,
  fixtureUrl: URL,
  schema: string,
) {
  const roleSuffix = randomUUID().replaceAll("-", "");
  const apiRole = "api_" + roleSuffix,
    workerRole = "worker_" + roleSuffix;

  const grants = await readFile(
    new URL("../../../scripts/test-image-roles.sql", import.meta.url),
    "utf8",
  );
  await sql
    .raw(
      grants
        .replaceAll("nsgfw_api", apiRole)
        .replaceAll("nsgfw_runtime", workerRole),
    )
    .execute(db);
  await sql`grant usage on schema ${sql.id(schema)} to ${sql.id(apiRole)}`.execute(
    db,
  );
  await sql`grant select on drift_check,resource_drift to ${sql.id(apiRole)}`.execute(
    db,
  );
  await sql`grant select, insert on audit_entry to ${sql.id(apiRole)}`.execute(
    db,
  );
  await sql`grant select, update(delivered) on audit_stdout to ${sql.id(apiRole)}`.execute(
    db,
  );
  await sql`grant select, insert(tenant_id,object_id,refresh_until), update(groups,checked_at,refresh_until) on bearer_membership to ${sql.id(apiRole)}`.execute(
    db,
  );
  const serving = new URL(fixtureUrl);
  serving.searchParams.set(
    "options",
    "-c search_path=" + schema + " -c role=" + apiRole,
  );
  const runtime = openDatabase(serving.href);
  const {
    rows: [role],
  } = await sql<{ name: string }>`select current_user as name`.execute(runtime);
  if (role?.name !== apiRole)
    throw Error("Missing restricted browser API role");
  return {
    db: runtime,
    dropRoles: (connection: Db) =>
      sql`drop role ${sql.id(apiRole)}, ${sql.id(workerRole)}`.execute(
        connection,
      ),
  };
}
export async function replaceRecoveryRules(
  inventoryDb: Db,
  environmentId: string,
) {
  await sql`update network_observation set snapshot=jsonb_set(snapshot,'{managedNsgs,0,snapshot,rules}', '[]'::jsonb) where environment_id=${environmentId}`.execute(
    inventoryDb,
  );
}
export async function readRecoveryImportEvidence(evidence: Db) {
  const { rows } = await sql<{
    nsg: string;
    revision: string;
    action: string;
    setId: string;
  }>`select s.nsg_id nsg,o.pins#>>'{recoveryImport,revision}' revision,a.action,a."setId" from zone_operation o join zone_import_snapshot s on s.set_id=o.set_id join audit_entry a on a."setId"=o.set_id where a.action='onboardZone'`.execute(
    evidence,
  );
  return rows;
}
