import {
  preparedRetranslation,
  retranslationPublisher,
  prepareRetranslation,
} from "./retranslation.js";
import { preparedRevert, revertPublisher } from "./prepared-revert.js";
import { approvalRequirements, missingApprovals } from "./approval-review.js";
import {
  blockingEffect,
  digestEvidence,
  emergencyAuthorized,
  emergencyMissing,
  emergencyScopeKey,
  findingKey,
} from "./emergency.js";
import { heldResourceIds } from "./inventory-flags.js";
import { inventoryActor } from "./inventory-delta.js";
import { recoveryStatus, nextVersionNumber } from "./instance-recovery.js";
import {
  computeDraftPreview,
  targetMembership,
  translateDraft,
  versionWriteState,
  type Flow,
} from "@nsgfw/engine";
import type { ArmTarget, PolicyFinding } from "@nsgfw/model/environments";
import { hasRole } from "@nsgfw/model/access";
import { sql, type Kysely } from "kysely";
import type { Database } from "./index.js";
import {
  currentPreview,
  loadPreview,
  materializePreview,
} from "./draft-previews.js";
import { missingEditorScopes, type AccessActor } from "./access.js";
import { scopedRead, type CoverageAccess } from "./coverage-access.js";
import { retiredZones } from "./retired-zones.js";
import { auditTransaction } from "./audit-log.js";
import { plannedArmTarget } from "./deployment-plan.js";
import { memberPrecheckWrites } from "./deployment-members.js";
import {
  visibleMemberWrites,
  type VnetPrefixes,
} from "./preview-projection.js";

export type CheckPlannedPolicies = (
  writes: readonly {
    kind: string;
    resourceId: string;
    target: ArmTarget | null;
  }[],
) => Promise<{
  blocked: boolean;
  findings: (PolicyFinding & { resourceId: string })[];
}>;

export async function draftPolicyCheck(
  db: Kysely<Database>,
  tenant: string,
  actor: AccessActor | null,
  setId: string,
  revision: number,
  check: CheckPlannedPolicies,
  paths?: readonly Flow[],
  purpose: "preview" | "submit" | "emergency" = "preview",
) {
  if (purpose !== "preview" && (await recoveryStatus(db)).mode !== "normal")
    return { status: 409 };
  // The worker has no Session. Select only a retained tool proposal waiting for Policy.
  const selectionFor = async (trx: Kysely<Database>) => {
    if (actor) return currentPreview(trx, tenant, actor.id);
    return (
      await sql<{
        setId: string;
        revision: number;
        token: string;
        owned: boolean;
        summary: { status: string };
      }>`
      select s.id as "setId",s.revision,u.xmin::text as token,true as owned,p.summary
      from change_set s
      join change_set_submission u on u.set_id=s.id and u.revision=s.revision and u.policy_pending
      join change_set_preview p on p.set_id=s.id and p.revision=s.revision
      where s.tenant_id=${tenant} and s.id=${setId} and not s.discarded and (
        (s.owner_id='tool:rule-expiry' and exists(select from rule_expiry_action a join rule_base_value r on r.kind='rule' and r.id=a.rule_id and r.first_version=a.rule_version and r.end_version is null where a.set_id=s.id and a.tenant_id=s.tenant_id))
        or ((${preparedRetranslation} or (${preparedRevert})) and p.result #>> '{toolPaths,hold}' is null and not exists(select from rebase_conflict f where f.set_id=s.id and f.resolved_revision is null))
        or (s.owner_id=${inventoryActor} and s.inventory_adopt is not null))
      and not exists(select from version_commit c where c.set_id=s.id)`.execute(
        trx,
      )
    ).rows[0];
  };
  const read = async <T>(
    fn: (trx: Kysely<Database>, access?: CoverageAccess) => Promise<T>,
  ) => {
    if (actor)
      return scopedRead(db, tenant, actor, "editor", fn, {
        currentMembership: purpose === "submit",
      });
    const body = await db
      .transaction()
      .setIsolationLevel("repeatable read")
      .execute((trx) => fn(trx));
    return body === undefined
      ? { status: 404 as const }
      : { status: 200 as const, body };
  };
  const selection = await read(selectionFor);
  if (selection.status !== 200) return { status: selection.status };
  const current = selection.body;
  if (!current || current.setId !== setId) return { status: 404 };
  if (purpose === "submit" && !current.owned) return { status: 403 };
  if (current.revision !== revision || current.summary?.status !== "ready")
    return { status: 409 };
  const source = await loadPreview(db, { set_id: setId, revision }, paths);
  if (!source) return { status: 409 };
  const draft = materializePreview(source);
  if (purpose === "emergency") draft.engineReview = "carry";
  const translation = translateDraft(draft);
  const preview = computeDraftPreview(draft, translation);
  if (preview.status !== "ready") return { status: 409 };
  const { snapshot } = translation;
  const target = versionWriteState(snapshot);
  const retired = await retiredZones(db, tenant, source.baseVersion);
  const zones = new Map(
    [...retired, ...draft.baseline.zones, ...draft.candidate.zones].flatMap(
      (zone) =>
        [zone.managedNsgId, zone.subnetId].map(
          (id) => [id.toLowerCase(), zone] as const,
        ),
    ),
  );
  const previous = new Map(
    source.resources.map((r) => [r.resource_id.toLowerCase(), r]),
  );
  const scopes = async () =>
    read(async (trx, access) => {
      if (
        purpose === "emergency" &&
        (await recoveryStatus(trx)).mode !== "normal"
      )
        return;
      const latest = await selectionFor(trx);
      if (
        latest?.token !== current.token ||
        latest.revision !== revision ||
        latest.setId !== setId
      )
        return;
      if (
        purpose === "preview" &&
        access &&
        (
          await missingEditorScopes(
            trx,
            tenant,
            access.grants,
            [
              ...new Set([
                ...preview.preview.affectedZoneIds,
                ...source.imports.map((entry) => entry.zoneId),
              ]),
            ],
            draft.candidate.zones,
          )
        ).length
      )
        return;
      let scopeKey;
      if (purpose === "emergency") {
        if (!access || !actor || !("sessionHash" in actor)) return;
        const requirements = await approvalRequirements(
          trx,
          tenant,
          draft,
          translation,
        );
        const missing = emergencyMissing(
          await missingApprovals(trx, tenant, setId, revision, requirements),
          translation.carriedZoneIds,
        );
        if (!emergencyAuthorized(access.grants, requirements, missing)) return;
        scopeKey = await emergencyScopeKey(trx, setId, requirements, missing);
      }
      const { rows } = await sql<{
        subscription: string;
        env: string;
        flush: boolean;
      }>`select s.name subscription,e.id env,e.flush_connection flush from access_scope s join environment e on e.tenant_id=s.tenant_id and s.parent='environment:'||e.id where s.tenant_id=${tenant} and s.kind='subscription' and e.inventory='verified'`.execute(
        trx,
      );
      const verified = new Map(
        rows.map((r) => [r.subscription.toLowerCase(), r]),
      );
      const visible = new Set<string>();
      const held = await heldResourceIds(trx, tenant);
      for (const op of source.zones)
        if (
          op.pins.resolution?.action === "remove" ||
          op.pins.resolution?.action === "rehome"
        )
          held.delete(op.value.managedNsgId.toLowerCase());
      const readable: VnetPrefixes[] = [],
        hidden: VnetPrefixes[] = [];
      for (const zone of new Set(zones.values()))
        if (access?.canReadZone(zone) ?? true)
          readable.push({ vnetId: zone.vnetId, prefixes: zone.prefixes });
        else
          hidden.push({
            vnetId: zone.vnetId,
            prefixes: [...zone.prefixes, ...zone.settings.extraPrefixes],
          });
      const members =
        access &&
        visibleMemberWrites(preview.plan.writes, access, readable, hidden);
      for (const w of preview.plan.writes) {
        if (held.has(w.resourceId.toLowerCase())) continue;
        const zone = zones.get(w.resourceId.toLowerCase());
        const member = w.member?.value ?? w.asg;
        const sub = verified.get(
          w.resourceId.split("/")[2]?.toLowerCase() ?? "",
        );
        if (
          !sub ||
          (member?.environmentId ??
            zone?.environmentId ??
            previous.get(w.resourceId.toLowerCase())?.environment_id) !==
            sub.env
        )
          return;
        if (
          !access ||
          (member
            ? members?.has(w)
            : zone
              ? access.canReadZone(zone)
              : hasRole(access.grants, "viewer", [
                  "instance",
                  "environment:" + sub.env,
                  "subscription:" + sub.subscription.toLowerCase(),
                ]))
        )
          visible.add(w.resourceId.toLowerCase());
        else if (purpose === "preview") return;
      }
      const instance = await trx
        .selectFrom("nsgfw_instance")
        .select("id")
        .executeTakeFirstOrThrow();
      const head = await trx
        .selectFrom("rule_base_version")
        .select("number")
        .orderBy("number", "desc")
        .executeTakeFirstOrThrow();
      if (head.number !== source.baseVersion) return;
      return {
        scopeKey,
        instanceId: instance.id,
        version: await nextVersionNumber(trx, head.number),
        verified,
        visible,
        held,
        full: access?.instance ?? false,
      };
    });
  const before = await scopes();
  if (before.status !== 200) return { status: 403 };
  const config = before.body;
  const members = memberPrecheckWrites(
    preview.plan.writes,
    config.instanceId,
    config.version,
    draft.memberSteps?.deployed.members ?? [],
    targetMembership(snapshot.base.addresses, snapshot.inventory).members,
  );
  const writes = preview.plan.writes
    .filter((w) => !config.held.has(w.resourceId.toLowerCase()))
    .map((w) => {
      const member = members.get(w.id);
      if (member)
        return {
          kind: w.kind,
          resourceId: w.resourceId,
          target: member.target,
        };
      const id = w.resourceId.toLowerCase();
      const zone = zones.get(id);
      const value =
        w.kind === "associateSubnet"
          ? target.subnets.find((s) => s.subnetId.toLowerCase() === id)
          : snapshot.nsgs.find((n) => n.managedNsgId.toLowerCase() === id);
      const prior = previous.get(id)?.arm_state;
      const region = snapshot.inventory.subnets?.find(
        (s) => s.id.toLowerCase() === zone?.subnetId.toLowerCase(),
      )?.region;
      return {
        kind: w.kind,
        resourceId: w.resourceId,
        target: plannedArmTarget(
          value,
          region ?? (prior?.kind === "nsg" ? prior.location : null),
          config.instanceId,
          config.version,
          config.verified.get(id.split("/")[2] ?? "")?.flush ?? false,
        ),
      };
    });
  const result = await check(writes).catch(() => null);
  const after = await scopes();
  if (after.status !== 200) return { status: 403 };
  const configAfter = after.body;
  if (
    configAfter.scopeKey !== config.scopeKey ||
    preview.plan.writes.some(
      (w) =>
        configAfter.held.has(w.resourceId.toLowerCase()) !==
        config.held.has(w.resourceId.toLowerCase()),
    ) ||
    configAfter.version !== config.version
  )
    return { status: 409 };
  if (
    writes.some(
      ({ resourceId, target }) =>
        target?.kind === "nsg" &&
        target.flushConnection !==
          configAfter.verified.get(
            resourceId.split("/")[2]?.toLowerCase() ?? "",
          )?.flush,
    )
  )
    return { status: 409 };
  if (!result) return { status: 503 };
  const evidence = result.findings.map((f) => {
    const nsg = snapshot.nsgs.find(
      (n) => n.managedNsgId.toLowerCase() === f.resourceId.toLowerCase(),
    );
    const rule =
      nsg &&
      [...nsg.inbound, ...nsg.outbound].find((r) => r.name === f.ruleName);
    const ruleId = rule?.origin.kind === "rule" ? rule.origin.ruleId : null;
    return { ...f, ruleId };
  });
  const findings = configAfter.full
    ? evidence
    : evidence.map((f) => ({ resourceId: f.resourceId, effect: f.effect }));
  const unverifiedDeletes = writes
    .filter(
      (w) =>
        !w.target &&
        !findings.some(
          (f) =>
            f.resourceId === w.resourceId &&
            f.effect.toLowerCase() === "denyaction",
        ),
    )
    .map((w) => w.resourceId);
  const writeKey =
    purpose === "emergency"
      ? digestEvidence(writes.map((w) => [w.resourceId, w.kind, w.target]))
      : "";
  const keys = result.findings.map(findingKey);
  if (
    purpose === "emergency" &&
    result.findings.some(
      (f) =>
        !writes.some(
          (w) => w.resourceId.toLowerCase() === f.resourceId.toLowerCase(),
        ),
    )
  )
    return { status: 503 };
  const emergency =
    purpose === "emergency" && config.scopeKey
      ? {
          writeKey,
          scopeKey: config.scopeKey,
          version: config.version,
          policy: evidence,
          reviewKey: digestEvidence([
            actor?.id,
            setId,
            revision,
            current.token,
            config.scopeKey,
            configAfter.full,
            [...configAfter.visible].sort(),
            config.version,
            writeKey,
            keys,
            unverifiedDeletes,
            result.blocked,
          ]),
          blockingKeys: [
            ...new Set(
              result.findings
                .filter((f) => blockingEffect(f.effect))
                .map(findingKey),
            ),
          ].sort(),
        }
      : undefined;
  if (emergency && result.blocked && !emergency.blockingKeys.length)
    return { status: 503 };
  return {
    status: 200,
    emergency,
    token: current.token,
    evidence: { revision, findings: evidence, unverifiedDeletes },
    body: {
      blocked: result.blocked,
      findings: emergency
        ? findings.map((f, i) => ({
            ...f,
            resourceId: configAfter.visible.has(f.resourceId.toLowerCase())
              ? f.resourceId
              : "",
            key: keys[i],
          }))
        : findings,
      ...(emergency && {
        resourceIds: [...configAfter.visible],
        reviewKey: emergency.reviewKey,
        blockingKeys: emergency.blockingKeys,
      }),
      ...(unverifiedDeletes.length && {
        unverifiedDeletes: emergency
          ? unverifiedDeletes.map((id) =>
              configAfter.visible.has(id.toLowerCase()) ? id : "",
            )
          : unverifiedDeletes,
      }),
    },
  };
}

export async function submitPreparedExpiries(
  db: Kysely<Database>,
  tenant: string,
  check: CheckPlannedPolicies,
  paths?: readonly Flow[],
) {
  await prepareRetranslation(db, tenant);
  const { rows } = await sql<{
    id: string;
    revision: number;
    rule: string;
    expiry: string;
    owner: string;
  }>`select s.id,s.revision,s.owner_id as owner,a.rule_id as rule,r.value->>'expiryDate' expiry from change_set s
 join change_set_submission u on u.set_id=s.id and u.revision=s.revision and u.policy_pending
 left join rule_expiry_action a on a.set_id=s.id and a.tenant_id=s.tenant_id left join rule_base_value r on r.kind='rule' and r.id=a.rule_id and r.first_version=a.rule_version and r.end_version is null
 where s.tenant_id=${tenant} and ((s.owner_id='tool:rule-expiry' and r.id is not null) or (s.owner_id=${inventoryActor} and s.inventory_adopt is not null)) and not s.discarded order by s.id`.execute(
    db,
  );
  const reverts = await sql<{
    id: string;
    revision: number;
    owner: string;
    rule: null;
    expiry: null;
  }>`
    select s.id,s.revision,case when ${preparedRetranslation} then ${retranslationPublisher.id} else ${revertPublisher.id} end as owner,null as rule,null as expiry from change_set s join change_set_submission u on u.set_id=s.id and u.revision=s.revision
    where s.tenant_id=${tenant} and u.policy_pending and ((${preparedRevert}) or (${preparedRetranslation})) and not s.discarded and not exists(select from version_commit c where c.set_id=s.id)`.execute(
    db,
  );
  for (const row of [...rows, ...reverts.rows]) {
    const policy = await draftPolicyCheck(
      db,
      tenant,
      null,
      row.id,
      row.revision,
      check,
      paths,
      "submit",
    );
    if (policy.status !== 200 || !policy.body) continue;
    const { blocked } = policy.body;
    const token = policy.token;
    await auditTransaction(db, async (trx, record) => {
      if ((await recoveryStatus(trx, "share")).mode !== "normal") return;
      const live =
        await sql`select from change_set s join change_set_submission u on u.set_id=s.id and u.revision=s.revision
       where s.id=${row.id} and ${row.owner === retranslationPublisher.id ? preparedRetranslation : row.owner === revertPublisher.id ? preparedRevert : sql`s.owner_id=${row.owner}`} and s.tenant_id=${tenant} and not s.discarded and s.revision=${row.revision}
       and u.policy_pending and u.xmin::text=${token} for update of s,u`.execute(
          trx,
        );
      if (!live.rows.length) return;
      if (blocked) {
        if (row.rule === null) return;
        // An earlier tool-path or translation hold already owns this key.
        const notice =
          await sql`insert into rule_expiry_notice(tenant_id,rule_id,expiry_date,kind,audience,recipient_id,reason)
       values(${tenant},${row.rule},${row.expiry},'held','instanceAdmins',${tenant},'policyDenied')
       on conflict(tenant_id,rule_id,expiry_date,kind,audience,recipient_id) do update set reason=excluded.reason
       where rule_expiry_notice.reason is distinct from excluded.reason returning 1`.execute(
            trx,
          );
        if (!notice.rows.length) return;
      } else {
        await sql`update change_set_submission set policy_pending=false,policy_review=${JSON.stringify(policy.evidence)}::jsonb,submitted_at=clock_timestamp() where set_id=${row.id}`.execute(
          trx,
        );
      }
      record({
        tenantId: tenant,
        actorId: row.owner,
        actor:
          row.owner === inventoryActor
            ? "Azure inventory"
            : row.owner === revertPublisher.id
              ? revertPublisher.name
              : row.owner === retranslationPublisher.id
                ? retranslationPublisher.name
                : "Rule expiry",
        kind: "changeSets",
        action: "submit",
        subject: row.id,
        setId: row.id,
        reason: blocked
          ? "Azure Policy denies a planned write."
          : row.owner === revertPublisher.id
            ? "Submit prepared Revert"
            : row.owner === inventoryActor
              ? "Submit prepared Change set"
              : row.owner === retranslationPublisher.id
                ? "Submit Re-translation"
                : "Submit prepared expiry",
        result: blocked ? "blocked" : "success",
        scopes: ["instance"],
      });
    });
  }
}
