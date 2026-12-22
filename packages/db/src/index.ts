import * as writerHandover from "./migrations/033-writer-handover.js";
export { toolWriterObjectId } from "./instance-recovery.js";
export { readHandover } from "./writer-handover.js";
import * as recoveryResolution from "./migrations/031-recovery-resolution.js";
import { connectionOptions } from "./connection-options.js";
import {
  CompiledQuery,
  Kysely,
  PostgresDialect,
  sql,
  type Generated,
} from "kysely";
import { Migrator, type Migration } from "kysely/migration";
import pg from "pg";
import * as instanceRecovery from "./migrations/027-instance-recovery.js";
export * from "./instance-recovery.js";
import * as instance from "./migrations/001-instance.js";
import * as driftResolution from "./migrations/030-drift-resolution.js";
import * as driftDetection from "./migrations/026-drift-detection.js";
import * as peerOrder from "./migrations/032-peer-write-order.js";
import * as securityLayers from "./migrations/028-security-layers.js";
export * from "./drift.js";
import * as adminSettings from "./migrations/018-admin-settings.js";
export * from "./admin-settings.js";
import * as sessions from "./migrations/002-sessions.js";
import * as ruleEdits from "./migrations/003-rule-edits.js";
import * as environments from "./migrations/004-environments.js";
import * as inventory from "./migrations/007-network-inventory.js";
import * as preview from "./migrations/008-draft-preview.js";
import * as audit from "./migrations/011-audit-log.js";
import * as bearerRefresh from "./migrations/015c-bearer-refresh.js";
import * as bearerAccess from "./migrations/015b-bearer-access.js";
export * from "./bearer-access.js";
import * as auditVerification from "./migrations/013b-audit-verification.js";
import type { AuditVerificationTable } from "./audit-verification.js";
export * from "./audit-verification.js";
import type { AuditTables } from "./audit-log.js";
export * from "./audit-log.js";
import * as versions from "./migrations/009-versions.js";
import * as onboarding from "./migrations/010-zone-onboarding.js";
import * as writeOrder from "./migrations/020-write-order.js";
import * as writeOrderCycle from "./migrations/020b-write-order-cycle.js";
import * as deployment from "./migrations/013c-arm-deployment.js";
import * as deploymentReads from "./migrations/017a-deployment-reads.js";
import * as recovery from "./migrations/017b-deployment-recovery.js";
import * as prechecks from "./migrations/022-deployment-prechecks.js";
import * as writeAttempts from "./migrations/022a-regional-write-attempts.js";
import type { OnboardingTables } from "./zone-onboarding.js";
import * as historyZones from "./migrations/012-history-zone-operations.js";
import * as historyGuards from "./migrations/012b-history-retirement-guard.js";
import * as access from "./migrations/013-scope-assignments.js";
import * as stepUp from "./migrations/015a-session-auth-time.js";
export * from "./access.js";
export { scopedRead } from "./coverage-access.js";
import * as toolPaths from "./migrations/017-tool-paths.js";
export { readToolPaths, setToolPaths } from "./tool-paths.js";
export { zoneOperations } from "./zone-onboarding.js";
import * as rebase from "./migrations/014-rebase.js";
export {
  ruleOperations,
  objectOperations,
  lockDraftPublication,
} from "./effective-operations.js";
import * as retiredScopeRead from "./migrations/016b-retired-scope-read.js";
import * as retiredScopes from "./migrations/016-retired-vnet-scopes.js";
import * as policySettingsGuard from "./migrations/019-policy-settings.js";
import * as expiry from "./migrations/015-rule-expiry.js";
import * as coeditors from "./migrations/023-change-set-coeditors.js";
import * as scheduledCommits from "./migrations/035-scheduled-commits.js";
import * as folders from "./migrations/034-rule-folders.js";
import * as retranslation from "./migrations/038-engine-retranslation.js";
import * as emergency from "./migrations/036-emergency-commit.js";
import * as inventoryAdopt from "./migrations/037-inventory-adopt.js";
import * as managedAsg from "./migrations/039c-managed-asg.js";
import * as terraformBootstrapUpgrade from "./migrations/040c-terraform-bootstrap.js";
import * as terraformPublicationGrants from "./migrations/040d-terraform-publication-grants.js";
import * as terraformAzureDevOps from "./migrations/045-terraform-azure-devops.js";
import * as previewSettings from "./migrations/050-preview-settings.js";
import * as terraformSettingsUpgrade from "./migrations/040b-terraform-settings.js";
import * as terraformGithub from "./migrations/040-terraform-github.js";
import * as memberSteps from "./migrations/042-asg-member-steps.js";
import * as terraformDrift from "./migrations/044-terraform-drift.js";
import * as asgAutoAdopt from "./migrations/046-asg-auto-adopt.js";
import * as membershipDrift from "./migrations/047-asg-membership-drift.js";
import * as previewMemberWrites from "./migrations/048-preview-member-writes.js";
import * as terraformDriftConsole from "./migrations/049-terraform-drift-console.js";
import * as peDualstackAdopt from "./migrations/051-pe-dualstack-adopt.js";
import * as terraformManagedAsg from "./migrations/052-terraform-managed-asg.js";
import * as memberBarriers from "./migrations/053-member-barriers.js";
import * as recoveryAutoMerge from "./migrations/054-recovery-automerge.js";
import * as terraformMemberImports from "./migrations/055-terraform-member-imports.js";
import * as previewAddressLists from "./migrations/056-preview-address-lists.js";
import * as nsgBarriers from "./migrations/057-nsg-barriers.js";
import * as leftMembers from "./migrations/059-left-members.js";
import * as handoverMarkers from "./migrations/060-handover-markers.js";
import * as externalAsg from "./migrations/039b-external-asg.js";
import * as alerts from "./migrations/041-alert-notifications.js";
import * as precheckWaivers from "./migrations/043-precheck-waivers.js";
import * as folderHistory from "./migrations/039-folder-history.js";
import * as ruleBaseGeneration from "./migrations/039a-rule-base-generation.js";
import * as approvals from "./migrations/029-change-set-approval.js";
export { listChangeSets, manageChangeSets } from "./change-sets.js";
export * from "./rule-expiry.js";
export { claimInventoryProposal } from "./inventory-adopt.js";
export { ruleBaseAsgPairs, type AsgObjectPair } from "./external-asg.js";
import type { PreviewTables } from "./draft-previews.js";
import type { InventoryTables } from "./network-inventory.js";
export * from "./network-inventory.js";
export { zoneRules } from "./zone-rules.js";
export * from "./read-budget.js";
import type { EnvironmentTables } from "./environments.js";
export * from "./environments.js";
export * from "./job-queue.js";
export * from "./job-health.js";
import * as objects from "./migrations/005-objects.js";
import type { ObjectTables } from "./object-edits.js";
import * as ruleTable from "./migrations/006-rule-table.js";
import type { SessionTables } from "./sessions.js";
import type { RuleTables } from "./rule-tables.js";
export { refreshServiceTagCatalog } from "./service-tag-catalog.js";
export { refreshImport, type ImportChoice } from "./import-refresh.js";
export { ruleWorkspace } from "./rule-edits.js";
export * from "./draft-previews.js";
export { flowTuple } from "./flow-rule.js";
export { flowImpactInput } from "./flow-impact.js";
export { personalPreview, personalPreviewSummary } from "./scoped-preview.js";
export * from "./versions.js";
export { prepareRetranslation } from "./retranslation.js";
export {
  scheduleNotices,
  cancelSchedule,
  type ScheduleTime,
} from "./commit-schedules.js";
export { personalInbox } from "./inbox.js";
export {
  deliverDueAlerts,
  recentAlerts,
  queueTestAlert,
  type AlertChannel,
  type DeliverAlert,
  type AlertMessage,
} from "./alert-delivery.js";
export { reviewInbox, decideReview, type Decision } from "./approval-review.js";
export { setScopedLevel } from "./scoped-approval.js";
export * from "./deployment-views.js";
export { verifiedPrecheckScopes, deployedBaseline } from "./precheck.js";
export type {
  DeploymentPrecheck,
  PrecheckResource,
  PrecheckContext,
} from "./precheck.js";
export { exportVersion, exportVisibleVersion } from "./version-export.js";
export * from "./history-drafts.js";
export {
  readConflicts,
  resolveConflict,
  editingElsewhere,
  type Resolution,
} from "./conflict-resolution.js";
export {
  accessSession,
  endSession,
  replaceSession,
  startLogin,
  takeLogin,
  type StepUpIntent,
  type Preferences,
} from "./sessions.js";

export interface Database
  extends
    AuditTables,
    SessionTables,
    RuleTables,
    EnvironmentTables,
    ObjectTables,
    InventoryTables,
    OnboardingTables,
    PreviewTables {
  internal_space_operation: {
    set_id: string;
    revision: number;
    prefixes: string[];
    author_tenant: string;
    author_id: string;
  };
  superseded_operation: {
    set_id: string;
    kind: string;
    revision: number;
    base_version: number;
    superseded_at_revision: number;
    operation: Record<string, unknown>;
  };
  legacy_version_translation: PreviewTables["version_translation"];
  audit_verification: AuditVerificationTable;
  instance_commit_policy: {
    singleton: boolean;
    sharing_enabled: Generated<boolean>;
    azure_devops_enabled: Generated<boolean>;
    asg_auto_adopt_enabled: Generated<boolean>;
    pe_dualstack_adopt_enabled: Generated<boolean>;
    approval_level: import("./versions.js").ApprovalLevel;
  };
  nsgfw_instance: { singleton: Generated<boolean>; id: Generated<string> };
  kysely_migration: { name: string; timestamp: string };
}

import * as importReview from "./migrations/021b-import-review.js";
import * as zoneImport from "./migrations/021-zone-import.js";
export { cachedZoneFlows } from "./zone-flows.js";
export { refreshRuleHits } from "./rule-hits.js";
import * as ruleHits from "./migrations/025-rule-hits.js";
import * as zoneFlows from "./migrations/024-zone-flows.js";

const migrations = {
  "001-instance": instance,
  "002-sessions": sessions,
  "003-rule-edits": ruleEdits,
  "004-environments": environments,
  "005-objects": objects,
  "006-rule-table": ruleTable,
  "007-network-inventory": inventory,
  "008-draft-preview": preview,
  "009-versions": versions,
  "010-zone-onboarding": onboarding,
  "011-audit-log": audit,
  "012-history-zone-operations": historyZones,
  "012b-history-retirement-guard": historyGuards,
  "013-scope-assignments": access,
  "013b-audit-verification": auditVerification,
  "013c-arm-deployment": deployment,
  "014-rebase": rebase,
  "015-rule-expiry": expiry,
  "015a-session-auth-time": stepUp,
  "015b-bearer-access": bearerAccess,
  "015c-bearer-refresh": bearerRefresh,
  "016-retired-vnet-scopes": retiredScopes,
  "016b-retired-scope-read": retiredScopeRead,
  "017-tool-paths": toolPaths,
  "017a-deployment-reads": deploymentReads,
  "017b-deployment-recovery": recovery,
  "018-admin-settings": adminSettings,
  "019-policy-settings": policySettingsGuard,
  "020-write-order": writeOrder,
  "020b-write-order-cycle": writeOrderCycle,
  "021-zone-import": zoneImport,
  "021b-import-review": importReview,
  "022-deployment-prechecks": prechecks,
  "022a-regional-write-attempts": writeAttempts,
  "023-change-set-coeditors": coeditors,
  "024-zone-flows": zoneFlows,
  "025-rule-hits": ruleHits,
  "026-drift-detection": driftDetection,
  "027-instance-recovery": instanceRecovery,
  "028-security-layers": securityLayers,
  "029-change-set-approval": approvals,
  "030-drift-resolution": driftResolution,
  "031-recovery-resolution": recoveryResolution,
  "032-peer-write-order": peerOrder,
  "033-writer-handover": writerHandover,
  "034-rule-folders": folders,
  "035-scheduled-commits": scheduledCommits,
  "036-emergency-commit": emergency,
  "037-inventory-adopt": inventoryAdopt,
  "038-engine-retranslation": retranslation,
  "039-folder-history": folderHistory,
  "039a-rule-base-generation": ruleBaseGeneration,
  "039b-external-asg": externalAsg,
  "039c-managed-asg": managedAsg,
  "040-terraform-github": terraformGithub,
  "040b-terraform-settings": terraformSettingsUpgrade,
  "040c-terraform-bootstrap": terraformBootstrapUpgrade,
  "040d-terraform-publication-grants": terraformPublicationGrants,
  "041-alert-notifications": alerts,
  "042-asg-member-steps": memberSteps,
  "043-precheck-waivers": precheckWaivers,
  "044-terraform-drift": terraformDrift,
  "045-terraform-azure-devops": terraformAzureDevOps,
  "046-asg-auto-adopt": asgAutoAdopt,
  "047-asg-membership-drift": membershipDrift,
  "048-preview-member-writes": previewMemberWrites,
  "049-terraform-drift-console": terraformDriftConsole,
  "050-preview-settings": previewSettings,
  "051-pe-dualstack-adopt": peDualstackAdopt,
  "052-terraform-managed-asg": terraformManagedAsg,
  "053-member-barriers": memberBarriers,
  "054-recovery-automerge": recoveryAutoMerge,
  "055-terraform-member-imports": terraformMemberImports,
  "056-preview-address-lists": previewAddressLists,
  "057-nsg-barriers": nsgBarriers,
  "059-left-members": leftMembers,
  "060-handover-markers": handoverMarkers,
} satisfies Record<string, Migration>;

const runtimeConnections = new WeakMap<Kysely<Database>, string>();
/** Worker threads need their own pool and the same scoped PostgreSQL URL. */
export function databaseUrlForWorker(db: Kysely<Database>) {
  const url = runtimeConnections.get(db);
  if (!url) throw new Error("Missing worker database configuration.");
  return url;
}
/** pg's own default pool size. */
export const defaultDatabasePoolSize = 10;
export interface DatabaseOptions {
  /** Connections this pool may open. */
  poolSize?: number;
  /** Delay before a Preview of this pool's Change set writes is due. Unset
   * keeps the trigger's 500 ms. */
  previewDebounceMs?: number;
}
export function openDatabase(
  connectionString: string,
  mode: "runtime" | "migrate" = "runtime",
  options: DatabaseOptions = {},
) {
  const { previewDebounceMs } = options;
  if (
    previewDebounceMs !== undefined &&
    (!Number.isSafeInteger(previewDebounceMs) || previewDebounceMs < 0)
  )
    throw new Error("Invalid Preview debounce.");
  const pool = new pg.Pool({
    application_name: "nsgfw-recovery-aware",
    ...connectionOptions(connectionString),
    max: options.poolSize ?? defaultDatabasePoolSize,
    connectionTimeoutMillis: 3000,
    ...(mode === "runtime" && { statement_timeout: 3000, query_timeout: 4000 }),
  });
  // pg removes idle connections after an error. A later probe can reconnect.
  pool.on("error", () => {
    console.error("PostgreSQL closed an idle connection.");
  });
  // A checked-out client has no pool listener, so an error between its
  // queries (failover, terminated session) would end the process. Its next
  // query fails instead, and the pool drops it on release.
  pool.on("connect", (client) => {
    client.on("error", () => undefined);
    // After query_timeout pg still waits for the lost reply and queues every
    // later query behind it. End the client so the pool drops it on release.
    const query = client.query.bind(client) as (...args: unknown[]) => unknown;
    client.query = ((...args: unknown[]) => {
      const result = query(...args);
      if (result instanceof Promise)
        result.catch((error: unknown) => {
          if (error instanceof Error && error.message === "Query read timeout")
            void client.end().catch(() => undefined);
        });
      return result;
    }) as typeof client.query;
  });
  const db = new Kysely<Database>({
    dialect: new PostgresDialect({
      pool,
      async onCreateConnection(connection) {
        await connection.executeQuery(
          CompiledQuery.raw("set nsgfw.managed_asg_reader = '039c'"),
        );
        await connection.executeQuery(
          CompiledQuery.raw("set nsgfw.managed_asg_planner = '042'"),
        );
        await connection.executeQuery(
          CompiledQuery.raw("set nsgfw.member_write_reader = '048'"),
        );
        await connection.executeQuery(
          CompiledQuery.raw("set nsgfw.member_barrier_reader = '053'"),
        );
        await connection.executeQuery(
          CompiledQuery.raw("set nsgfw.preview_list_reader = '056'"),
        );
        // A session whose client vanished without a reset keeps its row
        // locks until TCP gives up (about two hours by default). Probe it so
        // a dead Deployment lease holder's locks go before its 45 s lease ends.
        await connection.executeQuery(
          CompiledQuery.raw(
            "select set_config('tcp_keepalives_idle','15',false), set_config('tcp_keepalives_interval','5',false), set_config('tcp_keepalives_count','3',false)",
          ),
        );
        if (previewDebounceMs !== undefined)
          await connection.executeQuery(
            CompiledQuery.raw(
              `set nsgfw.preview_debounce_ms = '${String(previewDebounceMs)}'`,
            ),
          );
      },
    }),
  });
  runtimeConnections.set(db, connectionString);
  return db;
}

/** Names in the migration ledger, none before the first migration. */
async function appliedMigrations(db: Kysely<Database>): Promise<Set<string>> {
  try {
    const applied = await db
      .selectFrom("kysely_migration")
      .select("name")
      .execute();
    return new Set(applied.map(({ name }) => name));
  } catch (error) {
    if (error instanceof pg.DatabaseError && error.code === "42P01")
      return new Set();
    throw error;
  }
}

/** Migrations of a newer release, if the ledger holds every migration of this
 * image and only later ones besides. */
function newerMigrations(applied: Set<string>): string[] {
  // Kysely's Migrator orders names this way.
  const own = Object.keys(migrations).sort((a, b) => a.localeCompare(b));
  const newest = own.at(-1);
  if (!newest || !own.every((name) => applied.has(name))) return [];
  const unknown = [...applied].filter((name) => !(name in migrations));
  return unknown.every((name) => name.localeCompare(newest) > 0)
    ? unknown.sort((a, b) => a.localeCompare(b))
    : [];
}

export async function migrate(db: Kysely<Database>): Promise<void> {
  const { schema } = await db
    .selectNoFrom(sql<string | null>`current_schema()`.as("schema"))
    .executeTakeFirstOrThrow();
  if (!schema) throw new Error("No writable migration schema configured.");

  // An operator who goes back to the previous image runs its migrate role
  // first. The Migrator rejects every ledger with a name it does not know.
  const newer = newerMigrations(await appliedMigrations(db.withSchema(schema)));
  if (newer.length) {
    console.log(
      `The database is newer than this image, no migration ran. Migrations of the newer release: ${newer.join(", ")}.`,
    );
    return;
  }

  const migrator = new Migrator({
    db,
    migrationTableSchema: schema,
    provider: { getMigrations: () => Promise.resolve(migrations) },
  });
  const { error, results } = await migrator.migrateToLatest();
  if (error !== undefined) {
    const failed = results?.find(({ status }) => status === "Error");
    throw new Error(
      `Database migration ${failed ? failed.migrationName + " " : ""}failed: ${error instanceof Error ? error.message : "unknown error"}`,
      { cause: error },
    );
  }
}

// Runtime credentials only need SELECT on the ledger. Additional migrations are
// additive so the previous app revision remains ready during a rolling upgrade.
export async function hasRequiredSchema(
  db: Kysely<Database>,
): Promise<boolean> {
  const applied = await appliedMigrations(db);
  return Object.keys(migrations).every((name) => applied.has(name));
}
export * from "./arm-deployments.js";
export * from "./policy-preview.js";
export * from "./deployment-recovery.js";
export {
  armWriteWaits,
  confirmMemberBarriers,
  heldMemberBarriers,
  memberBarrier,
  peerTargetMoved,
  type ArmWriteWait,
  type HeldMemberBarrier,
} from "./arm-write-waits.js";
export * from "./adopt-drift.js";
export * from "./drift-overwrite.js";
export * from "./terraform-drift.js";
export { armedPullRequests } from "./terraform-recovery.js";
export {
  findingKey,
  blockingEffect,
  waivedPolicyKeys,
  precheckWaivers,
  type PrecheckWaiver,
  freshEmergencySession,
} from "./emergency.js";
export * from "./precheck-waivers.js";
export * from "./emergency-reviews.js";

export { createPreviewLoader } from "./draft-previews.js";
export { withDeploymentLease } from "./deployment-lease.js";
export {
  prepareDeployment,
  publicationLock,
  terraformPlanClosesOnly,
} from "./deployment-plan.js";
export { memberStepsRequired } from "./deployment-managed-asg.js";
export { readableMember } from "./deployment-members.js";
export { scaleSetNic, scaleSetNicRow } from "./scale-set.js";
