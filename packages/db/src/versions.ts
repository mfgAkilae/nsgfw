import { pendingManagedAsgMembers } from "./deployment-managed-asg.js";
import {
  engineTransition,
  scopeTranslationPublication,
  type RetranslationPublicationContext,
  reconcileRetranslation,
  prepareRetranslation,
  retranslationPublisher,
  preparedRetranslation,
} from "./retranslation.js";
import { preparedRevert, revertPublisher } from "./prepared-revert.js";
import {
  digestEvidence,
  owedScopes,
  emergencyAuthorized,
  emergencyMissing,
  emergencyScopeKey,
  freshEmergencySession,
  type EmergencyRequest,
  findingKey,
  precheckWaiverKey,
  precheckWaivers,
  waiverKey,
} from "./emergency.js";
import { verifiedPrecheckScopes } from "./precheck.js";
import type { draftPolicyCheck } from "./policy-preview.js";
type EmergencyEvidence = NonNullable<
  Awaited<ReturnType<typeof draftPolicyCheck>>["emergency"]
>;
import { closingAdoptEnvironments } from "@nsgfw/engine";
import {
  heldResourceIds,
  lockInventoryObservations,
  resolutionAllowed,
  validInventoryProposal,
} from "./inventory-flags.js";
import { neutralSnapshot } from "./inventory-adopt.js";
import { inventoryActor } from "./inventory-delta.js";
import { automaticAdoptEnvironments } from "./member-adopt.js";
import {
  importedBaseline,
  deployedBaseline,
  type DeploymentPrecheck,
} from "./precheck.js";
import type { ReadWriterEvidence } from "@nsgfw/model";
import {
  boundHandover,
  handoverMatches,
  handoverState,
} from "./writer-handover.js";
import {
  failSchedule,
  runDueSchedules,
  saveSchedule,
  scheduledDraft,
  type ScheduleTime,
} from "./commit-schedules.js";
import { importObservationChanged, refreshImport } from "./import-refresh.js";
import { personalPreview } from "./scoped-preview.js";
import { instanceSettings, approvalChosen } from "./admin-settings.js";
import { materializeFolders } from "./folder-layout.js";
import { pastExpiry } from "./rule-operations.js";
import { sql, type Transaction, type Kysely } from "kysely";
import { auditTransaction, changeSetScopes, zoneScopes } from "./audit-log.js";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { recordedEnvironment } from "@nsgfw/model/environments";
import { readToolPaths, reviewToolPaths } from "./tool-paths.js";
import { versionSettingsSchema } from "@nsgfw/model";
import {
  engineVersion,
  translateDraft,
  computeDraftPreview,
  storedPreview,
  versionWriteState,
  type DraftPreview,
  type Flow,
  type TranslationSnapshot,
} from "@nsgfw/engine";
import {
  memberPrecheckWrites,
  plannedMembership,
} from "./deployment-members.js";
import {
  currentPreview,
  loadPreview,
  observedPreviewState,
  materializePreview,
} from "./draft-previews.js";
import {
  ruleBaseIntervals,
  ruleBaseValues,
  translationValues,
  translationFactKinds,
  type VersionValue,
} from "./version-values.js";
import type { Database } from "./index.js";
import { readManagedAsgWriterScopes } from "./managed-asg.js";
import {
  confirmedTerraformRoots,
  saveTerraformCommitConfirmations,
  terraformContractPath,
  terraformConfirmedDrift,
  driftAdoptions,
  dropChangedAdoptions,
  type TerraformCommitConfirmation,
  type TerraformCommitRoot,
} from "./terraform-drift.js";
import { refreshExternalAsgPins } from "./external-asg.js";
import { refreshOnboardingPins } from "./zone-onboarding.js";
import {
  lockAccess,
  freshAdmin,
  type SessionActor,
  type ScheduledActor,
  sessionGrants,
  type AccessActor,
} from "./access.js";
import type { AuditEvent } from "@nsgfw/model";
import { hasRole, type AccessGrant } from "@nsgfw/model/access";
import { nextVersionNumber, recoveryStatus } from "./instance-recovery.js";
import { plannedArmTarget, publicationLock } from "./deployment-plan.js";
import { rebaseOpenSets } from "./rebase.js";
import { participant, selectRemainingDraft } from "./change-sets.js";

import { scopedRead } from "./coverage-access.js";
import { versionVisibility } from "./version-visibility.js";

import {
  approvalRequirements,
  invalidateRebasedApprovals,
  missingApprovals,
  missingCommitEditorScopes,
} from "./approval-review.js";
import { approvalLevel, type ApprovalLevel } from "./commit-policy.js";

type Db = Kysely<Database>;
export { approvalLevel, type ApprovalLevel };

export function compareVisibleVersions(
  db: Db,
  tenant: string,
  actor: AccessActor,
  from: number,
  to: number,
) {
  return scopedRead(db, tenant, actor, "viewer", async (trx, access) => {
    const result = await compareVersions(trx, tenant, from, to);
    if (!result || access.instance || !result.changes.length) return result;
    const left = await versionVisibility(trx, access, tenant, actor.id, from);
    const right = await versionVisibility(trx, access, tenant, actor.id, to);
    return {
      from,
      to,
      changes: result.changes.flatMap((row) => {
        const before =
          row.change !== "added" && left.allows({ ...row, value: row.before });
        const after =
          row.change !== "removed" &&
          right.allows({ ...row, value: row.after });
        return before || after
          ? [
              {
                kind: row.kind,
                id: row.id,
                change: before ? (after ? "changed" : "removed") : "added",
                ...(before && { before: row.before }),
                ...(after && { after: row.after }),
              },
            ]
          : [];
      }),
    };
  });
}
export interface CommitRequest {
  emergency?: EmergencyRequest;
  setId: string;
  token: string;
  revision: number;
  description: string;
  ticket?: string;
  handoverConfirmationId?: string;
  toolPathConfirmation?: { reviewKey: string; reason: string };
  /** The touched Terraform root modules whose findings the committer confirmed. */
  terraformConfirmations?: TerraformCommitConfirmation[];
}
interface PublicationSettings {
  tenantId: string;
  approvalLevel: ApprovalLevel;
  accessContact?: string;
  publicOrigin?: string;
  paths?: readonly Flow[];
  toolClientId?: string | null;
  toolSubnetIds?: readonly string[];
}
export interface CommitSettings extends Omit<
  PublicationSettings,
  "approvalLevel"
> {
  accessContact: string;
  publicOrigin: string;
}
// Publication holds the shared Access lock. Settings and catalog mutations take its exclusive counterpart.
export async function publicationFacts(
  trx: Db,
  settings: PublicationSettings,
  snapshot: TranslationSnapshot,
  additionalToolPaths: readonly Flow[],
): Promise<VersionValue[]> {
  const { tenantId } = settings;
  const facts = translationValues(snapshot);
  const historicalSettings = versionSettingsSchema.partial().parse({
    approvalLevel: settings.approvalLevel,
    ...(await instanceSettings(trx, tenantId, settings.accessContact)),
    tenantId: settings.tenantId,
    publicOrigin: settings.publicOrigin,
    toolClientId: settings.toolClientId,
    toolSubnetIds: settings.toolSubnetIds,
    deploymentToolPaths: settings.paths ?? [],
    additionalToolPaths,
    internalAddressSpace: snapshot.base.internalAddressSpace,
  });
  for (const [id, value] of Object.entries(historicalSettings))
    if (value !== undefined) facts.push({ kind: "setting", id, value });

  const environments = await trx
    .selectFrom("environment")
    .select([
      "id",
      "name",
      "scope",
      "deployment_mode as deploymentMode",
      "asg_pattern as asgPattern",
      "terraform_settings as terraform",
      "nsg_pattern as nsgPattern",
      "resource_group_pattern as resourceGroupPattern",
      "drift_poll_minutes as driftPollMinutes",
      "flush_connection as flushConnection",
      "automatic_overwrite as automaticOverwrite",
      "hits_window_days as hitsWindowDays",
    ])
    .where("tenant_id", "=", tenantId)
    .orderBy("id")
    .execute();
  for (const env of environments)
    facts.push({
      kind: "environmentSetting",
      id: env.id,
      value: recordedEnvironment.parse({
        ...env,
        terraform: env.terraform ?? undefined,
      }),
    });
  facts.push({
    kind: "environmentSettingsRecorded",
    id: "recorded",
    value: true,
  });
  return facts;
}
export interface VersionHeader {
  emergency: boolean;
  number: number;
  committedAt: Date | null;
  historyAction: "restore" | "revert" | null;
  historyVersion: number | null;
  description: string | null;
  ticket: string | null;
  actor: string | null;
  actorId: string | null;
  engineVersion: string | null;
  setId: string | null;
  revision: number | null;
}

export interface ApprovalIntent {
  level: ApprovalLevel;
  previousLevel: ApprovalLevel;
  policyVersion: string;
}

export function setApprovalLevel(
  db: Db,
  level: ApprovalLevel,
  tenant: string,
  actor: SessionActor & { name: string },
) {
  return auditTransaction(db, async (trx, record) => {
    return applyApprovalLevel(trx, record, tenant, actor, level);
  });
}

export async function applyApprovalLevel(
  trx: Transaction<Database>,
  record: (event: AuditEvent) => void,
  tenant: string,
  actor: SessionActor & { name: string },
  level: ApprovalLevel,
  expected?: ApprovalIntent,
) {
  if ((await recoveryStatus(trx, "share")).mode !== "normal")
    return { status: 409 } as const;
  await lockAccess(trx);
  // Lock first so a blocked request samples the Admin grant and auth_time at the write.
  await trx
    .selectFrom("auth_session")
    .select("session_hash")
    .where("session_hash", "=", actor.sessionHash)
    .where("tenant_id", "=", tenant)
    .where("object_id", "=", actor.id)
    .forShare()
    .executeTakeFirst();
  // The row version also detects another administrator changing and restoring the level during sign-in.
  const policy = await trx
    .selectFrom("instance_commit_policy")
    .select(["approval_level", sql<string>`xmin::text`.as("version")])
    .where("singleton", "=", true)
    .forUpdate()
    .executeTakeFirstOrThrow();
  const before = policy.approval_level;
  const firstChoice = !(await approvalChosen(trx, tenant));
  const matches =
    !expected ||
    (before === expected.previousLevel &&
      policy.version === expected.policyVersion);
  const {
    rows: [result],
  } = await sql<{
    authorized: boolean;
    fresh: boolean;
    changed: boolean;
  }>`with ${freshAdmin(tenant, actor, ["instance"])},
    changed as (update instance_commit_policy set approval_level=${level} from fresh
      where singleton and (approval_level<>${level} or ${firstChoice}) and ${matches} returning 1)
    select exists(select from authorized) as authorized, exists(select from fresh) as fresh, exists(select from changed) as changed`.execute(
    trx,
  );
  if (!result?.authorized) return { status: 403 } as const;
  if (!matches) return { status: 409 } as const;
  if (!result.fresh)
    return {
      status: 428,
      intent: { previousLevel: before, policyVersion: policy.version, level },
    } as const;
  if (result.changed) {
    await sql`insert into instance_approval_event(tenant_id,actor_id,previous_level,new_level)
      values(${tenant},${actor.id},${before},${level})`.execute(trx);
    record({
      tenantId: tenant,
      actorId: actor.id,
      actor: actor.name,
      kind: "settings",
      action: "setApprovalLevel",
      subject: "Instance Approval level",
      reason: before + " → " + level,
      result: "success",
      scopes: ["instance"],
    });
  }
  return { status: 204 } as const;
}

export async function versionList(db: Db, tenant: string, number?: number) {
  const result =
    await sql<VersionHeader>`select v.number,c.committed_at as "committedAt",
    (e.version is not null and not e.request ? 'retranslationCarry') as emergency,c.description,c.ticket,c.actor_name as actor,coalesce(c.actor_id,s.owner_id) as "actorId",s.history_action as "historyAction",s.history_version as "historyVersion",
    c.engine_version as "engineVersion",c.set_id as "setId",c.revision
    from rule_base_version v left join version_commit c on c.number=v.number
    left join emergency_commit e on e.version=v.number
    left join change_set s on s.id=c.set_id
    where (c.set_id is null or s.tenant_id=${tenant})
    ${number === undefined ? sql`` : sql`and v.number=${number}`}
    order by v.number desc`.execute(db);
  return result.rows;
}

// A 034 replica must never acknowledge an Emergency Commit as a regular Commit.
function receiptToken(request: CommitRequest) {
  return request.emergency ? "emergency:" + request.token : request.token;
}
async function receipt(
  db: Db,
  tenant: string,
  actor: string,
  request: CommitRequest,
) {
  const row = (
    await sql<{
      number: number;
      revision: number;
      edit_token: string;
      emergency: EmergencyRequest | null;
      handoverId: string | null;
      confirmation: CommitRequest["toolPathConfirmation"] | null;
      description: string;
      ticket: string;
    }>`
    select case when not e.request ? 'retranslationCarry' then e.request end as emergency,c.number,c.revision,c.edit_token,c.description,c.ticket,u.handover->>'id' as "handoverId",case when c.tool_path_review ? 'reason' then c.tool_path_review end as confirmation from version_commit c
    left join emergency_commit e on e.version=c.number
    join change_set s on s.id=c.set_id
    left join change_set_submission u on u.set_id=c.set_id and u.revision=c.revision and not u.policy_pending
    where c.set_id=${request.setId} and s.tenant_id=${tenant} and coalesce(c.actor_id,s.owner_id)=${actor}
    for share of s`.execute(db)
  ).rows[0];
  if (!row) return;
  if (
    isDeepStrictEqual(row.emergency, request.emergency ?? null) &&
    row.handoverId === (request.handoverConfirmationId ?? null) &&
    row.revision === request.revision &&
    row.edit_token === receiptToken(request) &&
    row.description === request.description.trim() &&
    row.ticket === (request.ticket?.trim() ?? "") &&
    isDeepStrictEqual(row.confirmation, request.toolPathConfirmation ?? null)
  )
    return { status: 200, body: { number: row.number } } as const;
  return { status: 409, body: { reason: "alreadyCommitted" } } as const;
}

export function lockedReceipt(
  db: Db,
  tenant: string,
  actor: string,
  request: CommitRequest,
) {
  // Review mutations lock this Change set before changing its submission.
  // Committed sets retain the submission that the Version published.
  return db
    .transaction()
    .execute((trx) => receipt(trx, tenant, actor, request));
}

async function replaceValues(
  db: Db,
  table: "rule_base_value" | "version_fact",
  next: number,
  values: VersionValue[],
) {
  const name = sql.table(table);
  const base = table === "rule_base_value";
  const stored = base
    ? values.map((row) => {
        if (
          row.kind !== "address" ||
          !row.value ||
          typeof row.value !== "object" ||
          !("kind" in row.value) ||
          row.value.kind !== "managedAsg"
        )
          return row;
        return {
          kind: "managedAddress",
          id: row.id,
          value: { id: row.id },
          managed_asg: row.value,
        };
      })
    : values;
  const writesPins =
    base && stored.some((row) => row.kind === "managedAddress");
  const wanted = sql`with wanted as (select item->>'kind' as kind,item->>'id' as id,item->'value' as value,item->'managed_asg' as managed_asg
    from jsonb_array_elements(${JSON.stringify(stored)}::jsonb) as items(item))`;
  const sameKey = sql`wanted.kind=prev.kind and wanted.id=prev.id`;
  // Replace complete engine/catalog collections, including any removed members.
  // For other fact kinds, only a supplied key can supersede an open interval.
  const replaced =
    table === "rule_base_value"
      ? sql``
      : sql`and (
    prev.kind = any(${[...translationFactKinds, "environmentSetting", "environmentSettingsRecorded"]}::text[])
    or (prev.kind,prev.id) in (select kind,id from wanted))`;
  // Close first so the exclusion constraint holds after each statement.
  await sql`${wanted} update ${name} prev set end_version=${next} where prev.end_version is null ${replaced}
    and not exists (select from wanted where ${sameKey} and wanted.value=prev.value
      ${writesPins ? sql`and wanted.managed_asg is not distinct from prev.managed_asg` : sql``})`.execute(
    db,
  );
  await sql`${wanted} insert into ${name} (kind,id,first_version,value${writesPins ? sql`,managed_asg` : sql``})
    select wanted.kind,wanted.id,${next},wanted.value${writesPins ? sql`,wanted.managed_asg` : sql``} from wanted
    where not exists(select from ${name} prev where ${sameKey} and prev.end_version is null)`.execute(
    db,
  );
}

/** Caller holds the instance publication lock and has verified the base Version. */
export async function publishVersion(
  trx: Transaction<Database>,
  number: number,
  actor: { id: string; name: string },
  request: CommitRequest,
  baseValues: VersionValue[],
  facts: VersionValue[],
  reviewKey: string,
  snapshot: TranslationSnapshot,
  record: (event: AuditEvent) => void,
  context?: RetranslationPublicationContext,
  terraformCloseOnly = false,
) {
  if (
    context?.automaticAdoptEnvironmentIds &&
    (actor.id !== inventoryActor ||
      !context.automaticAdoptEnvironmentIds.length)
  )
    throw new Error(
      "Automatic Adopt requires an inventory publisher and changed Environments",
    );
  const tenant = await trx
    .selectFrom("change_set")
    .select("tenant_id")
    .where("id", "=", request.setId)
    .executeTakeFirstOrThrow();
  const pins = await sql<{
    id: string;
  }>`select lower(fact->>'id') id from zone_operation o left join lateral
    (select pins from zone_pin_revision r where r.set_id=o.set_id and r.zone_id=o.zone_id order by revision desc limit 1) r on true,
    lateral jsonb_array_elements(jsonb_build_array(coalesce(r.pins,o.pins)->'vnet',coalesce(r.pins,o.pins)->'subnet')) fact
    where o.set_id=${request.setId} and o.verb='onboard' and fact ? 'id'`.execute(
    trx,
  );
  const withNeutral = await neutralSnapshot(
    trx,
    tenant.tenant_id,
    snapshot,
    new Set(pins.rows.map((p) => p.id)),
  );
  if (withNeutral !== snapshot) {
    snapshot = withNeutral;
    const replaced = new Set<string>(translationFactKinds);
    facts = [
      ...facts.filter((f) => !replaced.has(f.kind)),
      ...translationValues(snapshot),
    ];
  }
  await sql`select set_config('nsgfw.managed_asg_publication',${request.setId},true),set_config('nsgfw.external_asg_publication',${request.setId},true),
    set_config('nsgfw.inventory_publication',${request.setId},true),set_config('nsgfw.asg_auto_adopt_publication',${request.setId},true)`.execute(
    trx,
  );
  const publication = await scopeTranslationPublication(
    trx,
    request.setId,
    snapshot,
    facts,
    context,
    record,
  );
  const { pending, carryOwed } = publication;
  snapshot = publication.snapshot;
  facts = publication.facts;
  await sql`select set_config('nsgfw.retranslation_publication',${request.setId},true)`.execute(
    trx,
  );
  const selections = await trx
    .selectFrom("current_change_set")
    .select(["tenant_id", "owner_id"])
    .where("set_id", "=", request.setId)
    .execute();
  const review = {
    reviewKey,
    ...(request.toolPathConfirmation && {
      reason: request.toolPathConfirmation.reason,
    }),
  };
  await sql`select set_config('nsgfw.reviewed_publication',${request.setId},true)`.execute(
    trx,
  );
  await sql`select set_config('nsgfw.reviewed_writer_handover',
    ${request.setId + ":" + String(request.revision) + ":" + (request.handoverConfirmationId ?? "")},true)`.execute(
    trx,
  );
  await sql`select set_config('nsgfw.approved_preview_publication',${request.setId},true),set_config('nsgfw.folder_publication',${request.setId},true)`.execute(
    trx,
  );
  await trx.insertInto("rule_base_version").values({ number }).execute();
  await sql`insert into version_commit(number,set_id,revision,edit_token,actor_name,actor_id,description,ticket,engine_version,tool_path_review,translation_pending,terraform_close_only)
      values(${number},${request.setId},${request.revision},${receiptToken(request)},${actor.name},${actor.id},${request.description.trim()},${request.ticket?.trim() ?? ""},${engineVersion},${JSON.stringify(review)}::jsonb,${pending},${terraformCloseOnly})`.execute(
    trx,
  );
  if (carryOwed.length && !request.emergency)
    await sql`insert into emergency_commit(version,request,policy,owed) values(${number},${JSON.stringify({ reason: "Re-translation · " + actor.name, retranslationCarry: true, waivers: {} })}::jsonb,'{}',${JSON.stringify(carryOwed)}::jsonb)`.execute(
      trx,
    );
  await replaceValues(trx, "rule_base_value", number, baseValues);
  const { storeManagedAsgHolds } = await import("./deployment-managed-asg.js");
  await storeManagedAsgHolds(trx, snapshot, tenant.tenant_id, number);
  await replaceValues(trx, "version_fact", number, facts);
  await rebaseOpenSets(
    trx,
    number,
    snapshot.base,
    snapshot.inventory,
    actor,
    record,
  );
  // The expiry compatibility trigger already advanced these proposals before
  // rebaseOpenSets enumerated drafts on older Versions.
  const toolReviews = await sql<{
    id: string;
    revision: number;
    tenant_id: string;
  }>`select s.id,s.revision,s.tenant_id from change_set s
    where s.owner_id='tool:rule-expiry' and s.base_version=${number} and not s.discarded
    and exists(select from change_set_submission u where u.set_id=s.id and u.policy_pending)
    and exists(select from change_set_approval a where a.set_id=s.id and a.invalidated_at is null)`.execute(
    trx,
  );
  for (const set of toolReviews.rows)
    await invalidateRebasedApprovals(
      trx,
      set.tenant_id,
      set.id,
      set.revision,
      record,
    );
  for (const person of selections)
    await selectRemainingDraft(trx, {
      tenant: person.tenant_id,
      id: person.owner_id,
    });
  return carryOwed;
}

/** Acquire after the policy lock. A previous replica can still hold an author row first. */
export async function lockPublicationAuthors(
  db: Db,
  tenantId: string,
  authorId: string,
) {
  // Rebase can reinsert an Edit by a former co-editor. Its Actor FK needs
  // a key-share lock even after that person has left the Change set.
  await sql`with drafts as (select s.id,s.tenant_id,s.owner_id from change_set s where not s.discarded
      and not exists(select from version_commit c where c.set_id=s.id)),
    authors as (select tenant_id,owner_id from drafts
      union all select c.tenant_id,c.owner_id from drafts s join current_change_set c on c.set_id=s.id
      union all select o.author_tenant,o.author_id from drafts s join internal_space_operation o on o.set_id=s.id
      union all select o.author_tenant,o.author_id from drafts s join rule_operation o on o.set_id=s.id
      union all select o.author_tenant,o.author_id from drafts s join object_operation o on o.set_id=s.id
      union all select o.author_tenant,o.author_id from drafts s join zone_operation o on o.set_id=s.id
      union all select s.tenant_id,o.author_id from drafts s join folder_operation o on o.set_id=s.id)
    select p.object_id from user_preferences p
      where (p.tenant_id,p.object_id)=(${tenantId},${authorId}) or
        (p.tenant_id,p.object_id) in (select tenant_id,owner_id from authors)
      order by p.tenant_id,p.object_id for update nowait`.execute(db);
}
function publicationBusy(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "55P03";
}
export async function retryPublication<T>(attempt: () => Promise<T>) {
  for (let retry = 0; ; retry++) {
    try {
      return await attempt();
    } catch (error) {
      if (!publicationBusy(error) || retry === 3) throw error;
      await delay(25 * 2 ** retry);
    }
  }
}
const expiryPublisher = {
  automatic: true,
  id: "tool:rule-expiry",
  name: "Rule expiry",
} as const;
const adoptPublisher = {
  automatic: true,
  id: inventoryActor,
  name: "Azure inventory",
} as const;
type Publisher =
  | typeof adoptPublisher
  | ScheduledActor
  | (AccessActor & { name: string })
  | typeof retranslationPublisher
  | typeof expiryPublisher
  | typeof revertPublisher;
function publisherGrants(db: Db, tenant: string, actor: Publisher) {
  return "automatic" in actor
    ? Promise.resolve<AccessGrant[]>([])
    : sessionGrants(db, tenant, actor, true);
}
function openToolProposal(
  tenant: string,
  setId: string,
  publisher:
    | typeof adoptPublisher
    | typeof expiryPublisher
    | typeof revertPublisher
    | typeof retranslationPublisher,
) {
  if (publisher === retranslationPublisher)
    return sql`from change_set s join change_set_submission u on u.set_id=s.id and u.revision=s.revision and not u.policy_pending join change_set_preview p on p.set_id=s.id and p.revision=s.revision where s.id=${setId} and s.tenant_id=${tenant} and ${preparedRetranslation} and not s.discarded and not exists(select from version_commit c where c.set_id=s.id)`;
  if (publisher === revertPublisher)
    return sql`from change_set s join change_set_submission u on u.set_id=s.id and u.revision=s.revision and not u.policy_pending
      join change_set_preview p on p.set_id=s.id and p.revision=s.revision
      where s.id=${setId} and s.tenant_id=${tenant} and ${preparedRevert} and not s.discarded
        and not exists(select from version_commit c where c.set_id=s.id)`;
  if (publisher === adoptPublisher)
    return sql`from change_set s join change_set_submission u on u.set_id=s.id and u.revision=s.revision and not u.policy_pending
    left join change_set_preview p on p.set_id=s.id and p.revision=s.revision where s.tenant_id=${tenant} and s.id=${setId} and s.owner_id=${inventoryActor} and s.inventory_adopt is not null and not s.discarded and not exists(select from version_commit c where c.set_id=s.id)`;

  return sql`from change_set s join rule_expiry_action a on a.set_id=s.id and a.tenant_id=s.tenant_id
    join rule_base_value r on r.kind='rule' and r.id=a.rule_id and r.first_version=a.rule_version and r.end_version is null
    join change_set_submission u on u.set_id=s.id and u.revision=s.revision and not u.policy_pending
    left join change_set_preview p on p.set_id=s.id and p.revision=s.revision
    where s.id=${setId} and s.tenant_id=${tenant} and s.owner_id=${expiryPublisher.id} and not s.discarded
    and r.value->>'action'='deny' and r.value->>'enabled'='true'
    and not exists(select from version_commit c where c.set_id=s.id)`;
}
export async function publishApprovedExpiries(
  db: Db,
  settings: Omit<PublicationSettings, "approvalLevel">,
  check: DeploymentPrecheck,
) {
  if ((await recoveryStatus(db)).mode !== "normal") return;
  const { rows } = await sql<{
    id: string;
    revision: number;
    base: number;
    description: string;
    retranslation: boolean;
    revert: boolean;
    owner: string;
  }>`select s.id,s.revision,s.base_version as base,s.description,s.owner_id as owner, (${preparedRevert}) as revert,(${preparedRetranslation}) as retranslation
    from change_set s join change_set_submission u on u.set_id=s.id and u.revision=s.revision and not u.policy_pending
    where s.tenant_id=${settings.tenantId} and (s.owner_id=${expiryPublisher.id} or (${preparedRevert}) or (${preparedRetranslation}) or (s.owner_id=${inventoryActor} and s.inventory_adopt is not null)) and not s.discarded
    and (s.inventory_adopt @> '{"closesOnly": true}'::jsonb or s.inventory_adopt @> '{"automatic": true}'::jsonb
      or exists(select from change_set_approval a where a.set_id=s.id and a.invalidated_at is null))
    and not exists(select from version_commit v where v.set_id=s.id) order by s.id`.execute(
    db,
  );
  for (const row of rows) {
    await publishReviewedVersion(
      db,
      row.retranslation
        ? retranslationPublisher
        : row.revert
          ? revertPublisher
          : row.owner === inventoryActor
            ? adoptPublisher
            : expiryPublisher,
      settings,
      {
        setId: row.id,
        revision: row.revision,
        token: JSON.stringify([row.id, row.base]),
        description: row.description,
      },
      check,
    );
  }
}
async function withPublicationLocks<T>(
  db: Db,
  tenantId: string,
  actor: Publisher,
  request: CommitRequest,
  publish: (
    trx: Transaction<Database>,
    level: ApprovalLevel,
    grants: AccessGrant[],
    record: (event: AuditEvent) => void,
  ) => Promise<T>,
) {
  // Older publishers own their author row before requesting the policy lock.
  // Never queue behind an author while holding that policy lock. Roll back
  // the entire attempt so the older publisher can finish and issue its receipt.
  try {
    return await retryPublication(() =>
      auditTransaction(db, async (trx, record) => {
        if ((await recoveryStatus(trx, "share")).mode !== "normal")
          return {
            status: 409,
            body: { reason: "recoveryGateClosed" },
          } as const;
        await lockAccess(trx);
        if (
          !("automatic" in actor) &&
          !hasRole(await publisherGrants(trx, tenantId, actor), "editor")
        )
          return { status: 403, body: { reason: "editorRequired" } } as const;
        const level = await approvalLevel(trx, true);
        await lockPublicationAuthors(trx, tenantId, actor.id);
        if (
          "expiresAt" in actor ||
          ("scheduleId" in actor && /^[a-f0-9-]{36}$/i.test(actor.id))
        )
          await sql`select from bearer_membership where tenant_id=${tenantId} and object_id=${actor.id}::uuid for share`.execute(
            trx,
          );
        const grants = await publisherGrants(trx, tenantId, actor);
        if (!("automatic" in actor) && !hasRole(grants, "editor"))
          return { status: 403, body: { reason: "editorRequired" } } as const;
        const replay = await receipt(trx, tenantId, actor.id, request);
        if (replay) return replay;
        return publish(trx, level, grants, record);
      }),
    );
  } catch (error) {
    if (!publicationBusy(error)) throw error;
    return (
      (await lockedReceipt(db, tenantId, actor.id, request)) ??
      ({ status: 503, body: { reason: "busy" } } as const)
    );
  }
}

/** The HTTP worker performs materialization ahead of the Instance publication lock.
 * The author lock also serializes with the edit API in older replicas. */
export async function commitVersion(
  db: Db,
  actor: AccessActor & { name: string },
  settings: CommitSettings,
  request: CommitRequest,
  check: DeploymentPrecheck,
  readWriters?: ReadWriterEvidence,
  schedule?: ScheduleTime,
  emergencyEvidence?: EmergencyEvidence,
) {
  return publishReviewedVersion(
    db,
    actor,
    settings,
    request,
    check,
    readWriters,
    schedule,
    emergencyEvidence,
  );
}

export async function publishScheduledCommits(
  db: Db,
  settings: Omit<PublicationSettings, "approvalLevel">,
  check: DeploymentPrecheck,
  readWriters?: ReadWriterEvidence,
) {
  await prepareRetranslation(db, settings.tenantId);
  return runDueSchedules(db, settings.tenantId, (actor, request) =>
    publishReviewedVersion(db, actor, settings, request, check, readWriters),
  );
}
async function publishReviewedVersion(
  db: Db,
  actor: Publisher,
  settings: Omit<PublicationSettings, "approvalLevel">,
  request: CommitRequest,
  check: DeploymentPrecheck,
  readWriters?: ReadWriterEvidence,
  schedule?: ScheduleTime,
  emergencyEvidence?: EmergencyEvidence,
) {
  const { tenantId } = settings;
  // A scheduled run names the root modules whose findings changed since the
  // person confirmed them, or whose Drift the person may no longer confirm; a
  // person sees them again in the Commit dialog.
  const terraformRefusal = ({
    missing,
    forbidden,
  }: {
    missing: readonly TerraformCommitRoot[];
    forbidden: readonly TerraformCommitRoot[];
  }) => {
    const named = (roots: readonly TerraformCommitRoot[]) =>
      roots
        .map((root) => root.environmentName + " · " + (root.path ?? root.root))
        .join(", ");
    if (forbidden.length)
      return "scheduleId" in actor
        ? ({
            status: 403,
            body: {
              reason: "terraformConfirmationForbidden",
              detail: named(forbidden),
            },
          } as const)
        : ({
            status: 403,
            body: { reason: "terraformConfirmationForbidden" },
          } as const);
    return "scheduleId" in actor
      ? ({
          status: 409,
          body: {
            reason: "terraformConfirmationChanged",
            detail: named(missing),
          },
        } as const)
      : ({
          status: 409,
          body: { reason: "terraformConfirmationRequired" },
        } as const);
  };
  const prior = await lockedReceipt(db, tenantId, actor.id, request);
  if (prior) return prior;
  if ((await recoveryStatus(db)).mode !== "normal")
    return { status: 409, body: { reason: "recoveryGateClosed" } } as const;
  const scheduled =
    "scheduleId" in actor
      ? await scheduledDraft(db, tenantId, actor, request.setId)
      : undefined;
  const manualProposal =
    !("automatic" in actor || "scheduleId" in actor) &&
    !request.emergency &&
    !schedule &&
    (
      await sql`select 1 ${openToolProposal(tenantId, request.setId, retranslationPublisher)}`.execute(
        db,
      )
    ).rows.length > 0;
  if (manualProposal && "kind" in actor && actor.kind === "servicePrincipal")
    return { status: 403, body: { reason: "humanEditorRequired" } } as const;
  const proposalPublisher =
    "automatic" in actor
      ? actor
      : manualProposal
        ? retranslationPublisher
        : undefined;
  const current =
    "scheduleId" in actor
      ? scheduled && {
          ...scheduled,
          token: JSON.stringify([scheduled.token, scheduled.base]),
        }
      : proposalPublisher
        ? (
            await sql<{
              setId: string;
              revision: number;
              token: string;
              conflicts: number;
              summary: { status: string; reason?: string } | null;
            }>`select s.id as "setId",s.revision,
    '["'||s.id::text||'",'||s.base_version::text||']' as token,(select count(*)::int from rebase_conflict where set_id=s.id and resolved_revision is null) as conflicts,p.summary
    ${openToolProposal(tenantId, request.setId, proposalPublisher)}`.execute(db)
          ).rows[0]
        : await currentPreview(db, tenantId, actor.id);
  if (!current || current.setId !== request.setId)
    return (
      (await lockedReceipt(db, tenantId, actor.id, request)) ??
      ({ status: 404, body: { reason: "missingChangeSet" } } as const)
    );
  if (current.revision !== request.revision || current.token !== request.token)
    return { status: 409, body: { reason: "staleRevision" } } as const;
  if (
    "scheduleId" in actor &&
    !hasRole(await publisherGrants(db, tenantId, actor), "editor")
  )
    return { status: 403, body: { reason: "editorRequired" } } as const;
  if (!request.description.trim())
    return { status: 422, body: { reason: "descriptionRequired" } } as const;
  if (current.conflicts)
    return { status: 409, body: { reason: "unresolvedConflicts" } } as const;
  if (
    !proposalPublisher &&
    !("automatic" in actor) &&
    !("scheduleId" in actor) &&
    (await refreshImport(
      db,
      tenantId,
      actor,
      undefined,
      settings.toolSubnetIds,
      settings.paths,
    )) === 200
  )
    return { status: 409, body: { reason: "previewChanged" } } as const;
  if (
    "scheduleId" in actor &&
    (await importObservationChanged(db, tenantId, sql`${request.setId}::uuid`))
  )
    return { status: 409, body: { reason: "previewChanged" } } as const;
  if (
    !("automatic" in actor) &&
    !("scheduleId" in actor) &&
    (current.summary?.reason === "notOrderable" ||
      current.summary?.reason === "memberSteps")
  ) {
    const review = await personalPreview(
      db,
      tenantId,
      actor,
      request.setId,
      request.revision,
    );
    if (review.status === 403)
      return { status: 403, body: { reason: "forbidden" } } as const;
    const artifact = review.body?.artifact;
    if (artifact?.status === "blocked" && artifact.reason === "notOrderable")
      return {
        status: 409,
        body: { reason: artifact.reason, cycle: artifact.cycle },
      } as const;
    if (artifact?.status === "blocked" && artifact.reason === "memberSteps")
      return {
        status: 409,
        body: {
          reason: artifact.reason,
          limit: artifact.limit,
          flows: artifact.flows,
        },
      } as const;
  }
  if ("scheduleId" in actor && !current.summary)
    return { status: 503, body: { reason: "previewPending" } } as const;
  if (current.summary?.status !== "ready")
    return { status: 409, body: { reason: "previewRequired" } } as const;
  const source = await loadPreview(
    db,
    {
      set_id: request.setId,
      revision: request.revision,
    },
    settings.paths,
  );
  if (!source)
    return { status: 409, body: { reason: "staleRevision" } } as const;
  const reviewedDraft = materializePreview(source);
  if (request.emergency) reviewedDraft.engineReview = "carry";
  const reviewedOrdinary = translateDraft(reviewedDraft);
  const qualifiesForAutomaticAdopt =
    actor === adoptPublisher &&
    !!source.adopt &&
    reviewedDraft.edits.every((e) => e.kind === "inventory");
  const reviewedAuto =
    qualifiesForAutomaticAdopt &&
    (await automaticAdoptEnvironments(
      db,
      tenantId,
      source.adopt,
      reviewedDraft.candidate,
      reviewedOrdinary,
    ));
  if (
    reviewedAuto &&
    !(await validInventoryProposal(db, tenantId, request.setId))
  )
    return { status: 409, body: { reason: "inventoryChanged" } } as const;
  const reviewedTranslation = reviewedAuto
    ? translateDraft({
        ...reviewedDraft,
        engineReview: "carry",
        carryEnvironmentIds: reviewedAuto,
      })
    : reviewedOrdinary;
  const requirements = reviewedAuto
    ? []
    : await approvalRequirements(
        db,
        tenantId,
        reviewedDraft,
        reviewedTranslation,
      );
  if (manualProposal && !requirements.some((r) => r.level === "none"))
    return { status: 403, body: { reason: "toolCommitRequired" } } as const;
  const waiting =
    "waitingForRetranslation" in reviewedTranslation &&
    reviewedTranslation.waitingForRetranslation;
  const outstanding = emergencyMissing(
    await missingApprovals(
      db,
      tenantId,
      request.setId,
      request.revision,
      requirements,
    ),
    request.emergency ? reviewedTranslation.carriedZoneIds : undefined,
  );
  if (request.emergency) {
    if (
      !("sessionHash" in actor) ||
      !emergencyEvidence ||
      !emergencyAuthorized(
        await publisherGrants(db, tenantId, actor),
        requirements,
        outstanding,
      )
    )
      return { status: 403, body: { reason: "adminRequired" } } as const;
    if (
      !request.emergency.reason.trim() ||
      request.emergency.reviewKey !== emergencyEvidence.reviewKey ||
      !isDeepStrictEqual(
        Object.keys(request.emergency.waivers).sort(),
        emergencyEvidence.blockingKeys,
      ) ||
      Object.values(request.emergency.waivers).some((reason) => !reason.trim())
    )
      return { status: 409, body: { reason: "policyReviewChanged" } } as const;
  } else if (outstanding.length)
    return { status: 403, body: { reason: "approvalRequired" } } as const;
  // Neutral inventory can supply the Region of a carried NSG outside the
  // Adopt's changed subnet. Stage 1 must check the target Deployment will use.
  const inventoryRegions = (snapshot: TranslationSnapshot) =>
    new Map(
      snapshot.inventory.subnets?.map((subnet) => [
        subnet.id.toLowerCase(),
        subnet.region,
      ]),
    );
  const reviewedSnapshot = reviewedAuto
    ? await neutralSnapshot(
        db,
        tenantId,
        reviewedTranslation.snapshot,
        new Set(),
      )
    : reviewedTranslation.snapshot;
  const reviewed = computeDraftPreview(reviewedDraft, reviewedTranslation);
  const plannedVersion = await nextVersionNumber(db, source.baseVersion);
  const checkedIds = new Set<string>();
  const checkedFlush = new Map<string, boolean>();
  let writeKey = digestEvidence([]);
  const writeEnvironments = new Map<string, string>();
  let precheckFailure: string | null = null;
  let checkedWaivers: string | undefined;
  // Resolution can deliberately release a held NSG. Other writes must use
  // the same hold state when collecting evidence and when publishing.
  const heldWrites = async (connection: Db) => {
    const held = await heldResourceIds(connection, tenantId);
    for (const op of source.zones)
      if (
        op.pins.resolution?.action === "remove" ||
        op.pins.resolution?.action === "rehome"
      )
        held.delete(op.value.managedNsgId.toLowerCase());
    return held;
  };
  let reviewedHeld: Set<string> | undefined;
  if (
    !waiting &&
    !schedule &&
    reviewed.status === "ready" &&
    reviewed.plan.writes.length
  ) {
    const grants = await publisherGrants(db, tenantId, actor);
    const missing = missingCommitEditorScopes(requirements, grants);
    if (missing.length)
      return {
        status: 403,
        body: { reason: "editorRequired", scopes: missing },
      } as const;
    const zones = new Map(
      [
        ...reviewedDraft.baseline.zones,
        ...reviewedDraft.candidate.zones,
      ].flatMap((z) =>
        [z.subnetId, z.managedNsgId].map(
          (id) => [id.toLowerCase(), z] as const,
        ),
      ),
    );
    const pins = inventoryRegions(reviewedSnapshot);
    const previous = new Map(
      source.resources.map((r) => [r.resource_id.toLowerCase(), r]),
    );
    const imports = new Map(
      source.imports.map((entry) => [entry.zoneId, entry]),
    );
    const snapshot = reviewedSnapshot;
    const policies = new Map(
      snapshot.nsgs.map((n) => [n.managedNsgId.toLowerCase(), n]),
    );
    const associations = new Map(
      versionWriteState(snapshot).subnets.map((s) => [
        s.subnetId.toLowerCase(),
        s,
      ]),
    );
    const instance = await db
      .selectFrom("nsgfw_instance")
      .select("id")
      .executeTakeFirstOrThrow();
    const catalog = await db
      .selectFrom("environment")
      .select(["id", "flush_connection"])
      .where("tenant_id", "=", tenantId)
      .execute();
    const flush = new Map(catalog.map((e) => [e.id, e.flush_connection]));
    const held = (reviewedHeld = await heldWrites(db));
    const members = memberPrecheckWrites(
      reviewed.plan.writes,
      instance.id,
      plannedVersion,
      plannedMembership(reviewedDraft.memberSteps, snapshot),
    );
    const adopted = await driftAdoptions(db, request.setId, request.revision);
    const terraformRoots =
      "automatic" in actor
        ? { rows: [], missing: [], forbidden: [] }
        : await confirmedTerraformRoots(
            db,
            tenantId,
            request.setId,
            request.revision,
            reviewed.plan.writes.map((w) => w.resourceId),
            request.terraformConfirmations ?? [],
            grants,
          );
    if (terraformRoots.missing.length || terraformRoots.forbidden.length)
      return terraformRefusal(terraformRoots);
    const confirmedDrift = terraformConfirmedDrift(terraformRoots.rows);
    const resources = reviewed.plan.writes
      .filter((w) => !held.has(w.resourceId.toLowerCase()))
      .map((w) => {
        const member = members.get(w.id);
        if (member) {
          const confirmed = confirmedDrift.get(w.resourceId.toLowerCase());
          return {
            resourceId: w.resourceId,
            kind: w.kind,
            ...member,
            ...(confirmed && { confirmedDrift: confirmed }),
          };
        }
        const id = w.resourceId.toLowerCase(),
          zone = zones.get(id),
          prior = previous.get(id);
        checkedIds.add(id);
        const entry = zone && imports.get(zone.id);
        const adoption = entry && entry.nsgId.toLowerCase() === id;
        const swap = entry && w.kind === "associateSubnet";
        if (adoption) checkedIds.add(zone.subnetId.toLowerCase());
        if (swap) checkedIds.add(entry.nsgId.toLowerCase());
        const baseline = adoption
          ? importedBaseline(entry.snapshot)
          : deployedBaseline(prior?.arm_state ?? null, prior?.value ?? null);
        const environmentId =
          zone?.environmentId ?? prior?.environment_id ?? "";
        const adoptedDrift = adopted.get(id);
        const confirmed = confirmedDrift.get(id);
        const region =
          pins.get(zone?.subnetId.toLowerCase() ?? id) ??
          (baseline?.kind === "nsg" ? baseline.location : null);
        const value =
          w.kind === "associateSubnet"
            ? associations.get(id)
            : policies.get(id);
        const flushConnection = flush.get(environmentId) ?? false;
        if (value && "managedNsgId" in value && environmentId)
          checkedFlush.set(environmentId, flushConnection);
        return {
          resourceId: w.resourceId,
          kind: w.kind,
          environmentId,
          region,
          target: plannedArmTarget(
            value,
            region,
            instance.id,
            plannedVersion,
            flushConnection,
          ),
          ...(adoption && {
            related: {
              resourceId: zone.subnetId,
              previous: { kind: "subnet" as const, nsgId: entry.nsgId },
            },
          }),
          ...(swap && {
            related: {
              resourceId: entry.nsgId,
              previous: importedBaseline(entry.snapshot),
            },
          }),
          previous:
            baseline ??
            (w.kind === "associateSubnet"
              ? { kind: "subnet" as const, nsgId: entry?.nsgId ?? null }
              : null),
          ...(adoptedDrift && { adoptedDrift }),
          ...(confirmed && { confirmedDrift: confirmed }),
        };
      });
    if (request.emergency) {
      writeKey = digestEvidence(
        resources.map((w) => [w.resourceId, w.kind, w.target]),
      );
      for (const w of resources)
        writeEnvironments.set(
          w.resourceId.split("/")[2]?.toLowerCase() ?? "",
          w.environmentId,
        );
    } else {
      // Stage 1 checks these waivers and no others, so the Commit sees any
      // waiver change after this read.
      const waivers = await precheckWaivers(db, request.setId);
      checkedWaivers = waiverKey(waivers);
      precheckFailure = await check(resources, {
        stage: "commit",
        setId: request.setId,
        revision: request.revision,
        baseVersion: source.baseVersion,
        waivers: waivers.map(({ id, keys }) => ({ id, keys })),
      }).catch(() => "Deployment pre-check unavailable.");
    }
  }
  const publish = async (
    trx: Transaction<Database>,
    level: ApprovalLevel,
    grants: AccessGrant[],
    record: (event: AuditEvent) => void,
  ) => {
    const set =
      "scheduleId" in actor
        ? await scheduledDraft(trx, tenantId, actor, request.setId, true)
        : proposalPublisher
          ? (
              await sql<{
                base: number;
                revision: number;
                token: string;
                result: DraftPreview | null;
              }>`select s.base_version as base,s.revision,s.id::text as token,p.result ${openToolProposal(tenantId, request.setId, proposalPublisher)}`.execute(
                trx,
              )
            ).rows[0]
          : (
              await sql<{
                base: number;
                revision: number;
                token: string;
                result: DraftPreview | null;
              }>`
      select s.base_version as base,s.revision,c.token,p.result from current_change_set c
      join change_set s on s.id=c.set_id left join change_set_preview p on (p.set_id,p.revision)=(s.id,s.revision)
      where c.tenant_id=${tenantId} and c.owner_id=${actor.id} and s.id=${request.setId} and not s.discarded
        and ${participant({ tenant: tenantId, id: actor.id })}`.execute(trx)
            ).rows[0];
    if (
      !set ||
      set.revision !== request.revision ||
      JSON.stringify([set.token, set.base]) !== request.token
    )
      return { status: 409, body: { reason: "staleRevision" } } as const;
    await publicationLock.execute(trx);
    if ((await recoveryStatus(trx, "share")).mode !== "normal")
      return { status: 409, body: { reason: "recoveryGateClosed" } } as const;
    if (reviewedHeld && reviewed.status === "ready") {
      const before = reviewedHeld;
      const currentHeld = await heldWrites(trx);
      const holdsChanged = reviewed.plan.writes.some(({ resourceId }) => {
        const id = resourceId.toLowerCase();
        return before.has(id) !== currentHeld.has(id);
      });
      if (holdsChanged)
        return {
          status: 409,
          body: {
            reason: request.emergency
              ? "policyReviewChanged"
              : "inventoryChanged",
          },
        } as const;
    }
    const head = await trx
      .selectFrom("rule_base_version")
      .select("number")
      .orderBy("number", "desc")
      .limit(1)
      .executeTakeFirstOrThrow();
    const inventoryEnvironments = [
      ...(source.adopt ? [source.adopt.environment] : []),
      ...source.zones.flatMap(({ pins: { resolution } }) =>
        resolution
          ? [resolution.source, resolution.destination ?? resolution.source]
          : [],
      ),
    ];
    if (inventoryEnvironments.length)
      await lockInventoryObservations(trx, tenantId, inventoryEnvironments);
    if (
      source.adopt &&
      !(await validInventoryProposal(trx, tenantId, request.setId))
    )
      return { status: 409, body: { reason: "inventoryChanged" } } as const;
    if (head.number !== set.base)
      return { status: 409, body: { reason: "rebaseRequired" } } as const;
    // Operations and the base are fixed by the locked revision. Deployment
    // and peering observations can change while the worker waits to publish.
    const observed = await observedPreviewState(trx, tenantId);
    const currentFlush = checkedFlush.size
      ? await trx
          .selectFrom("environment")
          .select(["id", "flush_connection"])
          .where("tenant_id", "=", tenantId)
          .where("id", "in", [...checkedFlush.keys()])
          .orderBy("id")
          .forShare()
          .execute()
      : [];
    // saveObservations takes the exclusive access lock for both membership
    // ownership and permission evidence. Re-read under its shared counterpart.
    const pendingMembers = await pendingManagedAsgMembers(trx, tenantId, []);
    const writerScopes =
      pendingMembers.length ||
      reviewedDraft.candidate.addresses.some((o) => o.kind === "managedAsg") ||
      reviewedDraft.baseline.addresses.some((o) => o.kind === "managedAsg")
        ? await readManagedAsgWriterScopes(trx, tenantId)
        : [];
    const changed =
      !isDeepStrictEqual(pendingMembers, source.pendingMembers) ||
      !isDeepStrictEqual(writerScopes, source.writerScopes) ||
      !isDeepStrictEqual(observed.resources, source.resources) ||
      !isDeepStrictEqual(observed.members, source.members) ||
      !isDeepStrictEqual(observed.subscriptions, source.subscriptions) ||
      !isDeepStrictEqual(
        observed.memberEnvironments,
        source.memberEnvironments,
      ) ||
      !isDeepStrictEqual(
        observed.terraformEnvironments,
        source.terraformEnvironments,
      ) ||
      !isDeepStrictEqual(observed.observedVnets, source.observedVnets);
    const draft = changed
      ? materializePreview({
          ...source,
          ...observed,
          writerScopes,
          pendingMembers,
        })
      : reviewedDraft;
    if (request.emergency) draft.engineReview = "carry";
    const ordinary =
      changed || reviewedAuto ? translateDraft(draft) : reviewedOrdinary;
    const automaticAdoptEnvironmentIds =
      qualifiesForAutomaticAdopt &&
      draft.edits.every((e) => e.kind === "inventory") &&
      (await automaticAdoptEnvironments(
        trx,
        tenantId,
        source.adopt,
        draft.candidate,
        ordinary,
      ));
    if (!isDeepStrictEqual(automaticAdoptEnvironmentIds, reviewedAuto))
      return { status: 409, body: { reason: "inventoryChanged" } } as const;
    const translated = automaticAdoptEnvironmentIds
      ? translateDraft({
          ...draft,
          engineReview: "carry",
          carryEnvironmentIds: automaticAdoptEnvironmentIds,
        })
      : ordinary;
    const publishedSnapshot = automaticAdoptEnvironmentIds
      ? await neutralSnapshot(trx, tenantId, translated.snapshot, new Set())
      : translated.snapshot;
    if (
      automaticAdoptEnvironmentIds &&
      (!isDeepStrictEqual(
        versionWriteState(reviewedSnapshot),
        versionWriteState(publishedSnapshot),
      ) ||
        !isDeepStrictEqual(
          inventoryRegions(reviewedSnapshot),
          inventoryRegions(publishedSnapshot),
        ))
    )
      return { status: 409, body: { reason: "inventoryChanged" } } as const;
    const requirements = automaticAdoptEnvironmentIds
      ? []
      : await approvalRequirements(trx, tenantId, draft, translated);
    if (manualProposal && !requirements.some((r) => r.level === "none"))
      return { status: 403, body: { reason: "toolCommitRequired" } } as const;
    const actual = computeDraftPreview(draft, translated);
    if (
      actual.status === "blocked" &&
      (actual.reason === "managedAsgWriterRequired" ||
        actual.reason === "asgAdoptTerraform")
    )
      return { status: 409, body: { reason: actual.reason } } as const;
    const missing = missingCommitEditorScopes(requirements, grants);
    if (missing.length)
      return {
        status: 403,
        body: { reason: "editorRequired", scopes: missing },
      } as const;
    for (const op of source.zones) {
      if (
        op.pins.resolution &&
        !(await resolutionAllowed(
          trx,
          tenantId,
          op.value,
          op.pins.resolution,
          grants,
        ))
      )
        return {
          status: 409,
          body: { reason: "inventoryFlagChanged" },
        } as const;
    }
    const writerState = await handoverState(
      trx,
      tenantId,
      request.setId,
      request.revision,
      grants,
      "editor",
      readWriters,
    );
    if (writerState.restricted)
      return { status: 403, body: { reason: "editorRequired" } } as const;
    const confirmation = await boundHandover(trx, request.setId);
    if (
      confirmation?.id !== request.handoverConfirmationId ||
      !handoverMatches(writerState, confirmation, request.revision)
    )
      return {
        status: 409,
        body: { reason: "writerHandoverChanged" },
      } as const;
    if (precheckFailure)
      return {
        status: 409,
        body: { reason: "precheckFailed", detail: precheckFailure },
      } as const;
    // Stage 1 and the Emergency dialog read the waivers outside this
    // transaction. A grant or withdrawal waits for this lock or sees the Commit.
    if (
      checkedWaivers !== undefined ||
      (request.emergency && emergencyEvidence)
    )
      await sql`select from change_set where id=${request.setId} for key share`.execute(
        trx,
      );
    if (
      checkedWaivers !== undefined &&
      (await precheckWaiverKey(trx, request.setId)) !== checkedWaivers
    )
      return {
        status: 409,
        body: { reason: "precheckWaiversChanged" },
      } as const;
    const onboardingPins = await refreshOnboardingPins(
      trx,
      tenantId,
      head.number,
      source,
      settings.toolSubnetIds,
    );
    if (onboardingPins === "candidateUnavailable")
      return { status: 409, body: { reason: onboardingPins } } as const;
    const refreshedAsgs = await refreshExternalAsgPins(trx, tenantId, source);
    if (!refreshedAsgs)
      return { status: 409, body: { reason: "candidateUnavailable" } } as const;
    const configuredPaths = await readToolPaths(trx, tenantId);
    const currentPaths = reviewToolPaths(
      request.setId,
      request.revision,
      configuredPaths,
      settings.paths ?? [],
    );
    if (
      ((changed || automaticAdoptEnvironmentIds) &&
        (reviewed.status !== "ready" ||
          actual.status !== "ready" ||
          !isDeepStrictEqual(reviewed.plan.writes, actual.plan.writes))) ||
      (changed &&
        !isDeepStrictEqual(
          observed.resources.filter((r) =>
            checkedIds.has(r.resource_id.toLowerCase()),
          ),
          source.resources.filter((r) =>
            checkedIds.has(r.resource_id.toLowerCase()),
          ),
        )) ||
      currentFlush.length !== checkedFlush.size ||
      currentFlush.some((e) => checkedFlush.get(e.id) !== e.flush_connection) ||
      currentPaths.reviewKey !== source.toolPaths.reviewKey ||
      onboardingPins.length > 0 ||
      refreshedAsgs.length > 0 ||
      actual.status !== "ready" ||
      !isDeepStrictEqual(
        set.result && "preview" in set.result
          ? { ...set.result, preview: storedPreview(set.result.preview) }
          : set.result,
        JSON.parse(
          JSON.stringify(
            automaticAdoptEnvironmentIds
              ? computeDraftPreview(draft, ordinary)
              : request.emergency && translated.carriedZoneIds?.length
                ? computeDraftPreview({ ...draft, engineReview: "ordinary" })
                : actual,
          ),
        ) as unknown,
      )
    ) {
      if ("scheduleId" in actor) {
        const owner = await trx
          .selectFrom("change_set")
          .select("owner_id")
          .where("id", "=", request.setId)
          .executeTakeFirstOrThrow();
        await failSchedule(
          trx,
          tenantId,
          actor,
          request.setId,
          owner.owner_id,
          "previewChanged",
          record,
        );
      }
      // The deployed inputs can change after Review. Keep the artifact the
      // editor saw and enqueue a new revision using the same operations.
      await sql`select set_config('nsgfw.refresh_review','yes',true)`.execute(
        trx,
      );
      if (onboardingPins.length)
        await trx
          .insertInto("zone_pin_revision")
          .values(
            onboardingPins.map((pin) => ({
              ...pin,
              set_id: request.setId,
              revision: request.revision + 1,
            })),
          )
          .execute();
      let revision = request.revision;
      for (const { operation, pin } of refreshedAsgs) {
        await trx
          .insertInto("object_operation")
          .values({
            ...operation,
            revision: ++revision,
            verb: "edit",
            value: JSON.stringify(operation.value),
            asg_pin: JSON.stringify(pin),
          })
          .execute();
      }
      revision = Math.max(revision, request.revision + 1);
      await trx
        .updateTable("change_set")
        .set({ revision })
        .where("id", "=", request.setId)
        .execute();
      await invalidateRebasedApprovals(
        trx,
        tenantId,
        request.setId,
        revision,
        record,
      );
      await trx
        .updateTable("current_change_set")
        .set({ token: sql<string>`gen_random_uuid()` })
        .where("set_id", "=", request.setId)
        .execute();
      record({
        tenantId,
        actorId: actor.id,
        actor: actor.name,
        kind: "changeSets",
        action: refreshedAsgs.length
          ? "refreshExternalAsgPins"
          : onboardingPins.length
            ? "refreshOnboardingPins"
            : "refreshPreview",
        setId: request.setId,
        subject: request.setId,
        reason: refreshedAsgs.length
          ? "External ASG inventory changed since Review"
          : onboardingPins.length
            ? "Subnet or VNet inventory changed since Review"
            : "Deployment inputs changed since Review",
        result: "newRevision",
        scopes: onboardingPins.length
          ? zoneScopes(
              source.zones
                .filter((op) =>
                  onboardingPins.some((pin) => pin.zone_id === op.value.id),
                )
                .map((op) => op.value),
            )
          : await changeSetScopes(trx, request.setId),
      });
      return { status: 409, body: { reason: "previewChanged" } } as const;
    }
    const written = new Set(
      source.rules
        .filter((r) => r.verb === "create" || r.verb === "edit")
        .map((r) => r.value.id),
    );
    const previous = new Map(draft.baseline.rules.map((r) => [r.id, r]));
    const expired = draft.candidate.rules.find(
      (r) =>
        written.has(r.id) &&
        pastExpiry(r) &&
        !isDeepStrictEqual(r, previous.get(r.id)),
    );
    if (expired)
      return {
        status: 422,
        body: { reason: "pastExpiry", id: expired.id },
      } as const;
    const impact = actual.toolPaths;
    if (impact.hold && impact.hold !== "closingToolPath")
      return { status: 409, body: { reason: impact.hold } } as const;
    if (impact.hold === "closingToolPath") {
      if (
        !request.toolPathConfirmation?.reason.trim() ||
        request.toolPathConfirmation.reviewKey !== impact.reviewKey
      )
        return {
          status: 409,
          body: { reason: "toolPathConfirmationRequired" },
        } as const;
    } else if (request.toolPathConfirmation) {
      return {
        status: 409,
        body: { reason: "staleToolPathConfirmation" },
      } as const;
    }
    const currentGrants = await publisherGrants(trx, tenantId, actor);
    if (
      !("automatic" in actor) &&
      (!hasRole(currentGrants, "editor") ||
        writerState.paths.some(
          (path) => !hasRole(currentGrants, "editor", path),
        ))
    )
      return { status: 403, body: { reason: "editorRequired" } } as const;
    const missingAtPublication = missingCommitEditorScopes(
      requirements,
      currentGrants,
    );
    if (
      source.adopt &&
      "kind" in actor &&
      actor.kind === "servicePrincipal" &&
      requirements.some((r) => r.level === "none")
    )
      return { status: 403, body: { reason: "humanEditorRequired" } } as const;
    if (missingAtPublication.length)
      return {
        status: 403,
        body: { reason: "editorRequired", scopes: missingAtPublication },
      } as const;
    const outstanding = emergencyMissing(
      await missingApprovals(
        trx,
        tenantId,
        request.setId,
        request.revision,
        requirements,
      ),
      request.emergency ? translated.carriedZoneIds : undefined,
    );
    if (request.emergency && emergencyEvidence) {
      if (
        !("sessionHash" in actor) ||
        !emergencyAuthorized(currentGrants, requirements, outstanding)
      )
        return { status: 403, body: { reason: "adminRequired" } } as const;
      const verified = await verifiedPrecheckScopes(trx, tenantId);
      if (
        writeKey !== emergencyEvidence.writeKey ||
        plannedVersion !== emergencyEvidence.version ||
        (await precheckWaiverKey(trx, request.setId)) !==
          emergencyEvidence.waiverKey ||
        [...writeEnvironments].some(
          ([sub, env]) => verified.get(sub) !== env,
        ) ||
        (await emergencyScopeKey(
          trx,
          request.setId,
          requirements,
          outstanding,
        )) !== emergencyEvidence.scopeKey
      )
        return {
          status: 409,
          body: { reason: "policyReviewChanged" },
        } as const;
      if (!(await freshEmergencySession(trx, tenantId, actor)))
        return {
          status: 428,
          body: { reason: "freshSignInRequired" },
        } as const;
    } else if (outstanding.length)
      return { status: 403, body: { reason: "approvalRequired" } } as const;
    // The Commit dialog asks to confirm what the next pull request and its
    // apply change beyond the Change set in each touched root module. A
    // schedule keeps the confirmation, and its run checks it again.
    const terraformCheck = () =>
      "automatic" in actor
        ? Promise.resolve({ rows: [], missing: [], forbidden: [] })
        : confirmedTerraformRoots(
            trx,
            tenantId,
            request.setId,
            request.revision,
            actual.plan.writes.map((w) => w.resourceId),
            request.terraformConfirmations ?? [],
            grants,
          );
    if (
      !("automatic" in actor || "scheduleId" in actor) &&
      (waiting || schedule)
    ) {
      const roots = await terraformCheck();
      if (roots.missing.length || roots.forbidden.length)
        return terraformRefusal(roots);
    }
    if (waiting && !schedule) {
      await reconcileRetranslation(
        trx,
        tenantId,
        head.number,
        await engineTransition(trx, head.number),
        record,
      );
      if (!("automatic" in actor || "scheduleId" in actor)) {
        const saved = await saveSchedule(trx, actor, request, {
          afterRetranslation: true,
        });
        if (saved === "stale")
          return { status: 409, body: { reason: "scheduleChanged" } } as const;
        if (saved === "changed")
          record({
            tenantId,
            actorId: actor.id,
            actor: actor.name,
            kind: "commits",
            action: "queueAfterRetranslation",
            setId: request.setId,
            subject: request.setId,
            reason: "Re-translation",
            result: "success",
            scopes: await changeSetScopes(trx, request.setId),
          });
      }
      return {
        status: 202,
        body: { reason: "waitingForRetranslation" },
      } as const;
    }
    if (schedule && !("automatic" in actor) && !("scheduleId" in actor)) {
      const result = await saveSchedule(trx, actor, request, schedule);
      if (result === "stale")
        return { status: 409, body: { reason: "scheduleChanged" } } as const;
      if (result === "changed")
        record({
          tenantId,
          actorId: actor.id,
          actor: actor.name,
          kind: "commits",
          action: "scheduleCommit",
          setId: request.setId,
          subject: request.setId,
          reason: schedule.at,
          result: "success",
          scopes: await changeSetScopes(trx, request.setId),
        });
      return { status: 202, body: { reason: "scheduled" } } as const;
    }
    const terraformRoots = await terraformCheck();
    if (terraformRoots.missing.length || terraformRoots.forbidden.length)
      return terraformRefusal(terraformRoots);
    const layout = materializeFolders(
      { rules: source.base.rules, layout: source.folderBase },
      draft.candidate.rules,
      source.rules,
      source.folders.at(-1),
    );
    const folderNames = new Set(
      layout.folders.map((folder) => folder.name.toLowerCase()),
    );
    if (folderNames.size !== layout.folders.length)
      return { status: 422, body: { reason: "invalidFolder" } } as const;
    const baseValues = ruleBaseValues(publishedSnapshot.base, layout);
    const number = await nextVersionNumber(trx, head.number);
    if ((request.emergency || checkedIds.size) && number !== plannedVersion)
      return { status: 409, body: { reason: "previewChanged" } } as const;
    if ("layoutOnly" in actual)
      await sql`select set_config('nsgfw.layout_only_publication',${request.setId},true)`.execute(
        trx,
      );
    await dropChangedAdoptions(trx, request.setId, request.revision);
    const carryOwed = await publishVersion(
      trx,
      number,
      actor,
      request,
      baseValues,
      await publicationFacts(
        trx,
        {
          ...settings,
          approvalLevel: level,
          toolClientId: settings.toolClientId ?? null,
          toolSubnetIds: settings.toolSubnetIds ?? [],
        },
        publishedSnapshot,
        configuredPaths.additions,
      ),
      impact.reviewKey,
      publishedSnapshot,
      record,
      automaticAdoptEnvironmentIds
        ? { automaticAdoptEnvironmentIds }
        : request.emergency
          ? {
              carryEnvironmentIds: requirements.flatMap((r) =>
                r.zone ? [r.zone.environmentId] : [],
              ),
            }
          : undefined,
      "automatic" in actor &&
        source.zones.length === 0 &&
        Boolean(closingAdoptEnvironments(ordinary)),
    );
    await saveTerraformCommitConfirmations(trx, number, terraformRoots.rows);
    for (const root of terraformRoots.rows)
      record({
        tenantId,
        actorId: actor.id,
        actor: actor.name,
        kind: "commits",
        action: "confirmTerraformRoot",
        setId: request.setId,
        subject:
          "V" + String(number) + " · " + terraformContractPath(root.root),
        reason: [
          ...(root.handEdit
            ? [
                "The next pull request restores the hand-edited Data contract file.",
              ]
            : []),
          ...(Object.keys(root.drift).length
            ? ["The apply overwrites the Drift in the root module."]
            : []),
        ].join(" "),
        result: root.reviewed,
        scopes: ["environment:" + root.environmentId],
      });
    if (request.emergency && emergencyEvidence)
      await sql`insert into emergency_commit(version,request,policy,owed)
        values(${number},${JSON.stringify(request.emergency)}::jsonb,${JSON.stringify(emergencyEvidence.policy)}::jsonb,${JSON.stringify([...new Map([...owedScopes(requirements, outstanding), ...carryOwed].map((r) => [r.scope, r])).values()])}::jsonb)`.execute(
        trx,
      );
    // Seed the first Deployment with the association and the exact pre-Import policy.
    // The API may insert original observations, while only the worker writes arm_state.
    for (const entry of source.imports) {
      const zone = draft.candidate.zones.find((z) => z.id === entry.zoneId);
      const policy = draft.deployed.nsgs.find(
        (n) => n.managedNsgId.toLowerCase() === entry.nsgId.toLowerCase(),
      );
      if (!zone || !policy) throw new Error("Missing reviewed Import baseline");
      await trx
        .insertInto("deployed_state")
        .values({
          environment_id: zone.environmentId,
          kind: "nsg",
          resource_id: entry.nsgId,
          value: JSON.stringify({
            ...policy,
            importBaseline: importedBaseline(entry.snapshot),
          }),
        })
        .onConflict((c) =>
          c.columns(["environment_id", "kind", "resource_id"]).doNothing(),
        )
        .execute();
    }
    for (const { verb, value: zone, pins } of source.zones) {
      if (verb !== "onboard") continue;
      const value = draft.deployed.subnets.find(
        (s) => s.subnetId.toLowerCase() === zone.subnetId.toLowerCase(),
      );
      if (value)
        await trx
          .insertInto("deployed_state")
          .values({
            environment_id: zone.environmentId,
            kind: "subnet",
            resource_id: zone.subnetId,
            value: JSON.stringify({
              ...value,
              ...(pins.import?.disposition === "swap" && {
                importSource: pins.import.nsgId,
              }),
            }),
          })
          .onConflict((c) =>
            c.columns(["environment_id", "kind", "resource_id"]).doNothing(),
          )
          .execute();
    }
    const affected = new Set(actual.preview.affectedZoneIds);
    const scopes = zoneScopes(
      [...draft.baseline.zones, ...draft.candidate.zones].filter((z) =>
        affected.has(z.id),
      ),
    );
    const affectedScopes = [
      ...scopes,
      ...(await changeSetScopes(trx, request.setId)),
    ];
    if (request.toolPathConfirmation) {
      record({
        tenantId,
        actorId: actor.id,
        actor: actor.name,
        kind: "commits",
        action: "confirmToolPathClosure",
        setId: request.setId,
        subject:
          "V" +
          String(number) +
          " · Revision " +
          String(request.revision) +
          " · " +
          impact.reviewKey,
        reason: request.toolPathConfirmation.reason,
        ticket: request.ticket ?? null,
        result: JSON.stringify(
          impact.results.filter((r) => r.status === "closing"),
        ),
        scopes: affectedScopes,
      });
    }
    for (const [key, reason] of Object.entries(
      request.emergency?.waivers ?? {},
    )) {
      const finding = emergencyEvidence?.policy.find(
        (f) => findingKey(f) === key,
      );
      record({
        tenantId,
        actorId: actor.id,
        actor: actor.name,
        kind: "commits",
        action: "waivePolicyFinding",
        setId: request.setId,
        subject: "V" + String(number) + " · " + (finding?.resourceId ?? key),
        reason,
        result: JSON.stringify({
          key,
          assignmentId: finding?.assignmentId,
          effect: finding?.effect,
        }),
        scopes: zoneScopes(
          [...draft.baseline.zones, ...draft.candidate.zones].filter((z) =>
            [z.managedNsgId, z.subnetId].some(
              (id) => id.toLowerCase() === finding?.resourceId.toLowerCase(),
            ),
          ),
        ),
      });
    }
    record({
      tenantId,
      actorId: actor.id,
      actor: actor.name,
      kind: request.emergency ? "emergencyCommits" : "commits",
      action: request.emergency ? "emergencyCommit" : "commit",
      setId: request.setId,
      subject: "V" + String(number) + " · " + request.setId,
      reason: request.emergency?.reason.trim() ?? request.description.trim(),
      ticket: request.ticket?.trim() || null,
      result: "success",
      scopes: affectedScopes,
    });
    return { status: 201, body: { number } } as const;
  };
  return withPublicationLocks(db, tenantId, actor, request, publish);
}

async function historicalValues(db: Db, version: number) {
  const intervals = await ruleBaseIntervals(db);
  const rows = (
    await sql<VersionValue>`
    select kind,id,value from ${intervals} v where int4range(first_version,end_version,'[)') @> ${version}::int
    union all select kind,id,value from version_fact where int4range(first_version,end_version,'[)') @> ${version}::int
      and kind not in ('usage','coverage','environmentSettingsRecorded')`.execute(
      db,
    )
  ).rows;
  const legacy = await db
    .selectFrom("legacy_version_translation")
    .selectAll()
    .where("version", "=", version)
    .executeTakeFirst();
  if (legacy) {
    rows.push(
      ...translationValues({
        ...legacy,
        placements: legacy.placements ?? [],
      }).filter((row) => !["usage", "coverage"].includes(row.kind)),
    );
    if (legacy.internal_address_space)
      rows.push({
        kind: "setting",
        id: "internalAddressSpace",
        value: legacy.internal_address_space,
      });
  }
  return rows;
}

async function storedVersionDifferences(
  db: Db,
  tenant: string,
  from: number,
  to: number,
) {
  const result = await sql<{
    number: number;
    published: boolean;
  }>`select v.number,(c.number is not null) as published from rule_base_version v
    left join version_commit c on c.number=v.number left join change_set s on s.id=c.set_id
    where v.number in (${from},${to}) and (c.set_id is null or s.tenant_id=${tenant})`.execute(
    db,
  );
  if (result.rows.length !== (from === to ? 1 : 2)) return;
  if (from === to) return { from, to, changes: [] };
  if (result.rows.every((row) => row.published)) {
    const intervals = await ruleBaseIntervals(db);
    // Only interval boundaries between the two Versions can produce a difference.
    // A value changed and restored between them still compares equal.
    const lo = Math.min(from, to),
      hi = Math.max(from, to);
    const { rows } = await sql<{
      kind: string;
      id: string;
      change: string;
      before: unknown;
      after: unknown;
    }>`
      with vals as not materialized (
        select kind,id,first_version,end_version,value from ${intervals} v
        union all select kind,id,first_version,end_version,value from version_fact where kind not in ('coverage','usage','environmentSettingsRecorded')
      ), touched as (
        select distinct kind,id from vals where (first_version>${lo} and first_version<=${hi})
          or (end_version>${lo} and end_version<=${hi})
      )
      select t.kind,t.id,case when a.id is null then 'added' when b.id is null then 'removed' else 'changed' end as change,
        a.value as before,b.value as after from touched t
      left join vals a on (a.kind,a.id)=(t.kind,t.id) and a.first_version<=${from} and (a.end_version is null or a.end_version>${from})
      left join vals b on (b.kind,b.id)=(t.kind,t.id) and b.first_version<=${to} and (b.end_version is null or b.end_version>${to})
      where a.value is distinct from b.value order by t.kind,t.id`.execute(db);
    const changes = rows.map(({ kind, id, change, before, after }) => ({
      kind,
      id,
      change,
      ...(change !== "added" && { before }),
      ...(change !== "removed" && { after }),
    }));
    return { from, to, changes };
  }
  const [before, after] = await Promise.all([
    historicalValues(db, from),
    historicalValues(db, to),
  ]);
  const index = (rows: VersionValue[]) =>
    new Map(rows.map((r) => [JSON.stringify([r.kind, r.id]), r]));
  const left = index(before),
    right = index(after);
  const changes = [];
  for (const key of [...new Set([...left.keys(), ...right.keys()])].sort()) {
    const a = left.get(key),
      b = right.get(key);
    if (a && b && isDeepStrictEqual(a.value, b.value)) continue;
    const row = a ?? b;
    if (!row) continue;
    changes.push({
      kind: row.kind,
      id: row.id,
      change: a ? (b ? "changed" : "removed") : "added",
      before: a?.value,
      after: b?.value,
    });
  }
  return { from, to, changes };
}

/** Project each recorded setting through the export schema before detecting a
 * public difference. Unknown keys and malformed legacy sides disclose no value. */
export async function compareVersions(
  db: Db,
  tenant: string,
  from: number,
  to: number,
) {
  const result = await storedVersionDifferences(db, tenant, from, to);
  if (!result) return;
  return {
    ...result,
    changes: result.changes.flatMap((row) => {
      if (row.kind !== "setting" && row.kind !== "environmentSetting")
        return [row];
      const shape = versionSettingsSchema.shape;
      const field =
        row.kind === "environmentSetting"
          ? recordedEnvironment
          : Object.hasOwn(shape, row.id)
            ? shape[row.id as keyof typeof shape]
            : undefined;
      if (!field) return [];
      const before =
        row.change !== "added" ? field.safeParse(row.before).data : undefined;
      const after =
        row.change !== "removed" ? field.safeParse(row.after).data : undefined;
      if (isDeepStrictEqual(before, after)) return [];
      return [
        {
          kind: row.kind,
          id: row.id,
          change:
            before === undefined
              ? "added"
              : after === undefined
                ? "removed"
                : "changed",
          before,
          after,
        },
      ];
    }),
  };
}
