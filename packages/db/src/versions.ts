import { deployedBaseline, type DeploymentPrecheck } from "./precheck.js";
import { pastExpiry } from "./rule-operations.js";
import { auditTransaction, changeSetScopes, zoneScopes } from "./audit-log.js";
import { sql, type Kysely, type Transaction } from "kysely";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { readToolPaths, reviewToolPaths } from "./tool-paths.js";
import { versionSettingsSchema } from "@nsgfw/model";
import {
  engineVersion,
  defaultWarningSettings,
  translateDraft,
  computeDraftPreview,
  type DraftPreview,
  type Flow,
  type TranslationSnapshot,
} from "@nsgfw/engine";
import {
  currentPreview,
  readDraftPreview,
  loadPreview,
  observedPreviewState,
  materializePreview,
} from "./draft-previews.js";
import {
  ruleBaseValues,
  translationValues,
  type VersionValue,
} from "./version-values.js";
import type { Database } from "./index.js";
import { refreshOnboardingPins } from "./zone-onboarding.js";
import {
  lockAccess,
  sessionGrants,
  missingEditorScopes,
  type AccessActor,
} from "./access.js";
import type { AuditEvent } from "@nsgfw/model";
import { hasRole, type AccessGrant } from "@nsgfw/model/access";
import { publicationLock } from "./deployment-plan.js";
import { rebaseOpenSets } from "./rebase.js";

import { approvalLevel, type ApprovalLevel } from "./commit-policy.js";

type Db = Kysely<Database>;
export { approvalLevel, type ApprovalLevel };
export interface CommitRequest {
  setId: string;
  token: string;
  revision: number;
  description: string;
  ticket?: string;
  toolPathConfirmation?: { reviewKey: string; reason: string };
}
export interface CommitSettings {
  tenantId: string;
  accessContact: string;
  publicOrigin: string;
  toolClientId?: string;
  toolSubnetIds?: readonly string[];
  paths?: readonly Flow[];
}
export interface VersionHeader {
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

export function setApprovalLevel(
  db: Db,
  level: ApprovalLevel,
  tenant: string,
  actor: AccessActor & { name: string },
) {
  return auditTransaction(db, async (trx, record) => {
    await lockAccess(trx);
    if (
      !hasRole(await sessionGrants(trx, tenant, actor), "admin", ["instance"])
    )
      return 403;
    const before = await approvalLevel(trx, true);
    if (before === level) return 204;
    await sql`update instance_commit_policy set approval_level=${level} where singleton`.execute(
      trx,
    );
    await sql`insert into instance_approval_event(tenant_id,actor_id,previous_level,new_level)
      values(${tenant},${actor.id},${before},${level})`.execute(trx);
    record({
      tenantId: tenant,
      actorId: actor.id,
      actor: actor.name,
      kind: "settings",
      action: "setApprovalLevel",
      subject: "Instance Approval level",
      reason: before + " â†’ " + level,
      result: "success",
      scopes: ["instance"],
    });
    return 204;
  });
}

export async function versionList(db: Db, tenant: string, number?: number) {
  const result =
    await sql<VersionHeader>`select v.number,c.committed_at as "committedAt",
    c.description,c.ticket,c.actor_name as actor,s.owner_id as "actorId",s.history_action as "historyAction",s.history_version as "historyVersion",
    c.engine_version as "engineVersion",c.set_id as "setId",c.revision
    from rule_base_version v left join version_commit c on c.number=v.number
    left join change_set s on s.id=c.set_id
    where (c.set_id is null or s.tenant_id=${tenant})
    ${number === undefined ? sql`` : sql`and v.number=${number}`}
    order by v.number desc`.execute(db);
  return result.rows;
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
      confirmation: CommitRequest["toolPathConfirmation"] | null;
      description: string;
      ticket: string;
    }>`
    select c.number,c.revision,c.edit_token,c.description,c.ticket,case when c.tool_path_review ? 'reason' then c.tool_path_review end as confirmation from version_commit c
    join change_set s on s.id=c.set_id
    where c.set_id=${request.setId} and s.tenant_id=${tenant} and s.owner_id=${actor}`.execute(
      db,
    )
  ).rows[0];
  if (!row) return;
  if (
    row.revision === request.revision &&
    row.edit_token === request.token &&
    row.description === request.description.trim() &&
    row.ticket === (request.ticket?.trim() ?? "") &&
    isDeepStrictEqual(row.confirmation, request.toolPathConfirmation ?? null)
  )
    return { status: 200, body: { number: row.number } } as const;
  return { status: 409, body: { reason: "alreadyCommitted" } } as const;
}

async function replaceValues(
  db: Db,
  table: "rule_base_value" | "version_fact",
  next: number,
  values: VersionValue[],
) {
  const name = sql.table(table);
  const incoming = sql`(select item->>'kind' as kind,item->>'id' as id,item->'value' as value
    from jsonb_array_elements(${JSON.stringify(values)}::jsonb) as items(item)) wanted`;
  // Close first so the exclusion constraint holds after each statement.
  await sql`update ${name} prev set end_version=${next} where prev.end_version is null
    and not exists (select 1 from ${incoming} where wanted.kind=prev.kind and wanted.id=prev.id and wanted.value=prev.value)`.execute(
    db,
  );
  await sql`insert into ${name} (kind,id,first_version,value)
    select wanted.kind,wanted.id,${next},wanted.value from ${incoming}
    where not exists(select 1 from ${name} prev where prev.kind=wanted.kind and prev.id=wanted.id and prev.end_version is null)`.execute(
    db,
  );
}

export function commitSettingValues(
  settings: CommitSettings,
  level: ApprovalLevel,
  internalAddressSpace: readonly string[],
): VersionValue[] {
  return Object.entries(
    versionSettingsSchema.parse({
      approvalLevel: level,
      accessContact: settings.accessContact,
      tenantId: settings.tenantId,
      publicOrigin: settings.publicOrigin,
      toolClientId: settings.toolClientId ?? null,
      toolSubnetIds: settings.toolSubnetIds ?? [],
      internalAddressSpace: internalAddressSpace,
      ...defaultWarningSettings,
      settleSeconds: 10,
      privateEndpointSettleSeconds: 30,
      alertChannel: null,
    }),
  ).map(([id, value]) => ({ kind: "setting", id, value }));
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
) {
  const review = {
    reviewKey,
    ...(request.toolPathConfirmation && {
      reason: request.toolPathConfirmation.reason,
    }),
  };
  await trx.insertInto("rule_base_version").values({ number }).execute();
  await sql`insert into version_commit(number,set_id,revision,edit_token,actor_name,description,ticket,engine_version,tool_path_review)
      values(${number},${request.setId},${request.revision},${request.token},${actor.name},${request.description.trim()},${request.ticket?.trim() ?? ""},${engineVersion},${JSON.stringify(review)}::jsonb)`.execute(
    trx,
  );
  await replaceValues(trx, "rule_base_value", number, baseValues);
  await replaceValues(trx, "version_fact", number, facts);
  await rebaseOpenSets(
    trx,
    number,
    snapshot.base,
    snapshot.inventory,
    actor,
    record,
  );
}

/** Acquire after the policy lock. A previous replica can still hold an author row first. */
export async function lockPublicationAuthors(
  db: Db,
  tenantId: string,
  authorId: string,
) {
  await sql`select p.object_id from user_preferences p
      where (p.tenant_id,p.object_id)=(${tenantId},${authorId}) or exists (
        select 1 from change_set s where (s.tenant_id,s.owner_id)=(p.tenant_id,p.object_id)
        and not s.discarded and not exists(select 1 from version_commit c where c.set_id=s.id))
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
async function withPublicationLocks<T>(
  db: Db,
  tenantId: string,
  actor: AccessActor,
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
        await lockAccess(trx);
        const grants = await sessionGrants(trx, tenantId, actor);
        if (!hasRole(grants, "editor"))
          return { status: 403, body: { reason: "editorRequired" } } as const;
        const level = await approvalLevel(trx, true);
        await lockPublicationAuthors(trx, tenantId, actor.id);
        const replay = await receipt(trx, tenantId, actor.id, request);
        if (replay) return replay;
        return publish(trx, level, grants, record);
      }),
    );
  } catch (error) {
    if (!publicationBusy(error)) throw error;
    return (
      (await receipt(db, tenantId, actor.id, request)) ??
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
) {
  const { tenantId } = settings;
  const prior = await receipt(db, tenantId, actor.id, request);
  if (prior) return prior;
  const current = await currentPreview(db, tenantId, actor.id);
  if (!current || current.setId !== request.setId)
    return (
      (await receipt(db, tenantId, actor.id, request)) ??
      ({ status: 404, body: { reason: "missingChangeSet" } } as const)
    );
  if (current.revision !== request.revision || current.token !== request.token)
    return { status: 409, body: { reason: "staleRevision" } } as const;
  if (current.conflicts)
    return { status: 409, body: { reason: "unresolvedConflicts" } } as const;
  if (current.summary?.reason === "notOrderable") {
    const review = await readDraftPreview(
      db,
      tenantId,
      actor.id,
      request.setId,
      request.revision,
    );
    if (
      review?.result?.status === "blocked" &&
      review.result.reason === "notOrderable"
    )
      return {
        status: 409,
        body: { reason: review.result.reason, cycle: review.result.cycle },
      } as const;
  }
  if (current.summary?.status !== "ready")
    return { status: 409, body: { reason: "previewRequired" } } as const;
  if ((await approvalLevel(db)) !== "none")
    return { status: 403, body: { reason: "approvalRequired" } } as const;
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
  const reviewedTranslation = translateDraft(reviewedDraft);
  const reviewed = computeDraftPreview(reviewedDraft, reviewedTranslation);
  if (reviewed.status === "ready" && reviewed.plan.writes.length) {
    const grants = await sessionGrants(db, tenantId, actor);
    const missing = await missingEditorScopes(
      db,
      tenantId,
      grants,
      reviewedTranslation.preview.affectedZoneIds,
      reviewedDraft.candidate.zones,
    );
    if (missing.length)
      return {
        status: 403,
        body: { reason: "editorRequired", scopes: missing },
      } as const;
    const zones = new Map(
      [...reviewedDraft.baseline.zones, ...reviewedDraft.candidate.zones].flatMap((z) =>
        [z.subnetId, z.managedNsgId].map(
          (id) => [id.toLowerCase(), z] as const,
        ),
      ),
    );
    const pins = new Map(
      reviewedTranslation.snapshot.inventory.subnets?.map((p) => [
        p.id.toLowerCase(),
        p.region,
      ]),
    );
    const previous = new Map(
      source.resources.map((r) => [r.resource_id.toLowerCase(), r]),
    );
    const resources = reviewed.plan.writes.map((w) => {
      const id = w.resourceId.toLowerCase(),
        zone = zones.get(id),
        prior = previous.get(id);
      const baseline = deployedBaseline(
        prior?.arm_state ?? null,
        prior?.value ?? null,
      );
      return {
        resourceId: w.resourceId,
        kind: w.kind,
        environmentId: zone?.environmentId ?? prior?.environment_id ?? "",
        region:
          pins.get(zone?.subnetId.toLowerCase() ?? id) ??
          (baseline?.kind === "nsg" ? baseline.location : null),
        previous:
          baseline ??
          (w.kind === "associateSubnet"
            ? { kind: "subnet" as const, nsgId: null }
            : null),
      };
    });
    const failure = await check(resources, {
      stage: "commit",
      setId: request.setId,
      revision: request.revision,
      baseVersion: source.baseVersion,
    });
    if (failure)
      return {
        status: 409,
        body: { reason: "precheckFailed", detail: failure },
      } as const;
  }
  const publish = async (
    trx: Transaction<Database>,
    level: ApprovalLevel,
    grants: AccessGrant[],
    record: (event: AuditEvent) => void,
  ) => {
    if (level !== "none")
      return { status: 403, body: { reason: "approvalRequired" } } as const;
    const set = (
      await sql<{
        base: number;
        revision: number;
        token: string;
        result: DraftPreview | null;
      }>`
      select s.base_version as base,s.revision,c.token,p.result from current_change_set c
      join change_set s on s.id=c.set_id left join change_set_preview p on (p.set_id,p.revision)=(s.id,s.revision)
      where c.tenant_id=${tenantId} and c.owner_id=${actor.id} and s.id=${request.setId} and not s.discarded`.execute(
        trx,
      )
    ).rows[0];
    if (
      !set ||
      set.revision !== request.revision ||
      JSON.stringify([set.token, set.base]) !== request.token
    )
      return { status: 409, body: { reason: "staleRevision" } } as const;
    await publicationLock.execute(trx);
    const head = await trx
      .selectFrom("rule_base_version")
      .select("number")
      .orderBy("number", "desc")
      .limit(1)
      .executeTakeFirstOrThrow();
    if (head.number !== set.base)
      return { status: 409, body: { reason: "rebaseRequired" } } as const;
    // Operations and the base are fixed by the locked revision. Deployment
    // and peering observations can change while the worker waits to publish.
    const observed = await observedPreviewState(trx, tenantId);
    const changed =
      !isDeepStrictEqual(observed.resources, source.resources) ||
      !isDeepStrictEqual(observed.observedVnets, source.observedVnets);
    const draft = changed
      ? materializePreview({ ...source, ...observed })
      : reviewedDraft;
    const translated = changed ? translateDraft(draft) : reviewedTranslation;
    const actual = computeDraftPreview(draft, translated);
    const missing = await missingEditorScopes(
      trx,
      tenantId,
      grants,
      translated.preview.affectedZoneIds,
      draft.candidate.zones,
    );
    if (missing.length)
      return {
        status: 403,
        body: { reason: "editorRequired", scopes: missing },
      } as const;
    const pins = await refreshOnboardingPins(
      trx,
      tenantId,
      request.setId,
      request.revision + 1,
      source,
      settings.toolSubnetIds,
    );
    if (pins === "candidateUnavailable")
      return { status: 409, body: { reason: pins } } as const;
    const currentPaths = reviewToolPaths(
      request.setId,
      request.revision,
      await readToolPaths(trx, tenantId),
      settings.paths ?? [],
    );
    if (
      currentPaths.reviewKey !== source.toolPaths.reviewKey ||
      pins.length > 0 ||
      actual.status !== "ready" ||
      !isDeepStrictEqual(
        set.result,
        JSON.parse(JSON.stringify(actual)) as unknown,
      )
    ) {
      // The deployed inputs can change after Review. Keep the artifact the
      // editor saw and enqueue a new revision using the same operations.
      await trx
        .updateTable("change_set")
        .set({ revision: request.revision + 1 })
        .where("id", "=", request.setId)
        .execute();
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
        action: pins.length ? "refreshOnboardingPins" : "refreshPreview",
        setId: request.setId,
        subject: request.setId,
        reason: pins.length
          ? "Subnet or VNet inventory changed since Review"
          : "Deployment inputs changed since Review",
        result: "newRevision",
        scopes: pins.length
          ? zoneScopes(
              source.zones
                .filter((op) => pins.includes(op.value.id))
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
    const baseValues = ruleBaseValues(translated.snapshot.base);
    const facts = translationValues(translated.snapshot);
    facts.push(
      ...commitSettingValues(
        settings,
        level,
        draft.candidate.internalAddressSpace,
      ),
    );
    const number = head.number + 1;
    await publishVersion(
      trx,
      number,
      actor,
      request,
      baseValues,
      facts,
      impact.reviewKey,
      translated.snapshot,
      record,
    );
    // Until Deployment runs, subsequent Change sets plan from the observed unassociated subnet.
    for (const { verb, value: zone } of source.zones) {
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
            value: JSON.stringify(value),
          })
          .onConflict((c) =>
            c.columns(["environment_id", "kind", "resource_id"]).doNothing(),
          )
          .execute();
    }
    await trx
      .updateTable("current_change_set")
      .set({ set_id: null, token: sql<string>`gen_random_uuid()` })
      .where("tenant_id", "=", tenantId)
      .where("owner_id", "=", actor.id)
      .execute();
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
    record({
      tenantId,
      actorId: actor.id,
      actor: actor.name,
      kind: "commits",
      action: "commit",
      setId: request.setId,
      subject: "V" + String(number) + " · " + request.setId,
      reason: request.description.trim(),
      ticket: request.ticket?.trim() || null,
      result: "success",
      scopes: affectedScopes,
    });
    return { status: 201, body: { number } } as const;
  };
  return withPublicationLocks(db, tenantId, actor, request, publish);
}

async function historicalValues(db: Db, version: number) {
  const rows = (
    await sql<VersionValue>`
    select kind,id,value from rule_base_value where int4range(first_version,end_version,'[)') @> ${version}::int
    union all select kind,id,value from version_fact where int4range(first_version,end_version,'[)') @> ${version}::int
      and kind not in ('usage','coverage')`.execute(db)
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

export async function compareVersions(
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
        select kind,id,first_version,end_version,value from rule_base_value
        union all select kind,id,first_version,end_version,value from version_fact where kind not in ('coverage','usage')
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
