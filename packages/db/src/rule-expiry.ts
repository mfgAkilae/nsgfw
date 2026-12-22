import { publicationLock } from "./deployment-plan.js";
import { nextVersionNumber, recoveryStatus } from "./instance-recovery.js";
import {
  scopeApprovalLevels,
  effectiveApprovalLevel,
} from "./scoped-approval.js";
import { committedZonePath } from "./access.js";
import { randomUUID } from "node:crypto";
import { sql, type Kysely, type Transaction } from "kysely";
import {
  defaultInternalAddressSpace,
  ruleBaseSchema,
  type Rule,
  type RuleBase,
} from "@nsgfw/model";
import {
  closingAdoptEnvironments,
  evaluateToolPaths,
  readableRules,
  resolveCoverage,
  translateDraft,
} from "@nsgfw/engine";
import { lockSelection, selectDraft, selection } from "./change-sets.js";
import { lockDraftAuthor } from "./draft-author.js";
import { readToolPaths, reviewToolPaths } from "./tool-paths.js";
import { lockDraftPublication } from "./effective-operations.js";
import { pinnedTranslation } from "./draft-previews.js";
import { baseline } from "./rule-edits.js";
import {
  approvalLevel,
  publicationFacts,
  publishVersion,
  lockPublicationAuthors,
  retryPublication,
  type CommitSettings,
} from "./versions.js";
import { auditTransaction, zoneScopes } from "./audit-log.js";
import { editScopes } from "./edit-audit-scopes.js";
import { hasRole, scopePath } from "@nsgfw/model/access";
import {
  lockAccess,
  activePrincipal,
  missingEditorScopes,
  scopeNodes,
  sessionGrants,
  type AccessActor,
} from "./access.js";
import { type AuditEvent } from "@nsgfw/model";
import { authoredRules, type CoverageAccess } from "./coverage-access.js";
import { pinnedInventory } from "./zone-onboarding.js";
import { ruleBaseIntervals, versionEntities } from "./version-values.js";
import type { Database } from "./index.js";

type Db = Kysely<Database>;
const toolActor = "tool:rule-expiry";

async function prepare(
  db: Db,
  tenant: string,
  base: number,
  rule: Rule,
  first: number,
) {
  await sql`insert into user_preferences (tenant_id,object_id) values (${tenant},${toolActor}) on conflict do nothing`.execute(
    db,
  );
  const set = await db
    .insertInto("change_set")
    .values({
      tenant_id: tenant,
      owner_id: toolActor,
      base_version: base,
      revision: 1,
      ...(rule.action === "deny" && {
        description: "Disable expired deny Rule " + rule.id,
      }),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .insertInto("rule_operation")
    .values({
      set_id: set.id,
      revision: 1,
      rule_id: rule.id,
      author_tenant: tenant,
      author_id: toolActor,
      verb: "edit",
      value: JSON.stringify({ ...rule, enabled: false }),
      previous_id: null,
      next_id: null,
    })
    .execute();
  await sql`insert into rule_expiry_action values(${tenant},${rule.id},${first},${set.id})`.execute(
    db,
  );
  return set.id;
}

export type ExpirySettings = Partial<CommitSettings>;

async function expiryBaseline(db: Db, version: number) {
  const pinned = await pinnedTranslation(db, version);
  const base = ruleBaseSchema.parse({
    ...(await baseline(db, version)),
    internalAddressSpace: pinned?.internalAddressSpace ?? undefined,
  });
  const snapshot = pinned && { base, ...pinned.stored };
  return { base, snapshot };
}

function destinationZones(
  rule: Rule,
  coverage: ReturnType<typeof resolveCoverage>,
  missingSnapshot: boolean,
) {
  return new Set(
    coverage
      .addressMembers(rule.destination, missingSnapshot)
      .flatMap((member) => [...member.zones]),
  );
}

function denyImpact(
  { base, snapshot }: Awaited<ReturnType<typeof expiryBaseline>>,
  proposed: Rule,
) {
  const candidate = {
    ...base,
    rules: base.rules.map((rule) =>
      rule.id === proposed.id ? proposed : rule,
    ),
  };
  return translateDraft({
    baseline: base,
    candidate,
    stored: snapshot ?? null,
    edits: [],
  }).preview.affectedZoneIds;
}

async function claimScopes(
  db: Db,
  tenant: string,
  zones: RuleBase["zones"],
  ids: string[],
) {
  const nodes = await scopeNodes(db, tenant),
    levels = await scopeApprovalLevels(db, tenant);
  const none = ids.filter((id) => {
    const zone = zones.find((z) => z.id === id);
    return (
      effectiveApprovalLevel(
        levels,
        zone ? committedZonePath(nodes, zone) : ["instance"],
      ) === "none"
    );
  });
  // A mixed proposal needs a human committer for its unprotected Zones. For
  // a manual takeover of an entirely protected proposal, retain #81's gate.
  return none.length ? none : ids;
}

async function expiryEscalated(db: Db, tenant: string, setId: string) {
  const result =
    await sql`select 1 where exists(select from audit_entry where "tenantId"=${tenant} and "setId"=${setId} and action='reject' and result='success') or exists(select from rebase_conflict where set_id=${setId} and resolved_revision is null)`.execute(
      db,
    );
  return result.rows.length > 0;
}

async function canClaimExpiry(
  db: Db,
  tenant: string,
  setId: string,
  grants: Awaited<ReturnType<typeof sessionGrants>>,
  zones: RuleBase["zones"],
  affected: string[],
  escalated?: boolean,
  management = false,
) {
  if (!hasRole(grants, "editor")) return false;
  if (escalated ?? (await expiryEscalated(db, tenant, setId))) {
    const nodes = await scopeNodes(db, tenant);
    return (
      hasRole(grants, "admin", ["instance"]) ||
      zones.some(
        (zone) =>
          affected.includes(zone.id) &&
          hasRole(grants, "admin", committedZonePath(nodes, zone)),
      )
    );
  }
  if (management) {
    if (hasRole(grants, "viewer", ["instance"])) return true;
    const nodes = await scopeNodes(db, tenant);
    return zones.some(
      (zone) =>
        affected.includes(zone.id) &&
        hasRole(grants, "viewer", committedZonePath(nodes, zone)),
    );
  }
  return !(
    await missingEditorScopes(
      db,
      tenant,
      grants,
      await claimScopes(db, tenant, zones, affected),
      zones,
    )
  ).length;
}

async function affectedScopes(
  db: Db,
  tenant: string,
  zones: RuleBase["zones"],
  ids: string[],
) {
  const nodes = await scopeNodes(db, tenant);
  return [
    ...zoneScopes(zones.filter((z) => ids.includes(z.id))),
    ...ids.flatMap((id) =>
      scopePath(nodes, "zone:" + id).filter((key) => key !== "instance"),
    ),
  ];
}

async function processRule(
  db: Transaction<Database>,
  settings: ExpirySettings,
  id: string,
  today: string,
  record: (event: AuditEvent) => void,
) {
  // Serialize with human Commits and other replicas. Each Rule sees the Version
  // published by its predecessor, including when two Rules protect the same flow.
  if ((await recoveryStatus(db, "share")).mode !== "normal") return;
  await lockAccess(db);
  const level = await approvalLevel(db, true);
  const current = (
    await sql<{
      value: Rule;
      first_version: number;
    }>`select value,first_version from rule_base_value
    where kind='rule' and id=${id} and end_version is null and value->>'enabled'='true'
    and value->>'expiryDate' <= to_char(${today}::date+14,'YYYY-MM-DD')`.execute(
      db,
    )
  ).rows[0];
  const rule = current?.value;
  if (!current || !rule?.expiryDate) return;
  const head = (
    await sql<{
      number: number;
      tenant: string | null;
    }>`select v.number,s.tenant_id as tenant
    from rule_base_version v left join version_commit c on c.number=v.number
    left join change_set s on s.id=c.set_id order by v.number desc limit 1`.execute(
      db,
    )
  ).rows[0];
  const tenant = settings.tenantId ?? head?.tenant;
  if (!head || !tenant || (head.tenant !== null && head.tenant !== tenant))
    return;
  const identity = { tenantId: tenant, actorId: toolActor, actor: "nsgfw" };
  if (rule.expiryDate <= today && rule.action === "deny") {
    // A pre-029 worker can still prepare a Deny after the migration backfill.
    // Only its open, undescribed tool draft needs the policy check. A rejected
    // submission retains its description and must stay out of the inbox.
    const existing = await sql`
      with action as (
        select set_id from rule_expiry_action
        where tenant_id=${tenant} and rule_id=${id} and rule_version=${current.first_version}
      ), legacy as (
        update change_set s set description=${"Disable expired deny Rule " + id}
        from action a where s.id=a.set_id and s.tenant_id=${tenant}
          and s.owner_id=${toolActor} and s.description='' and not s.discarded
          and not exists(select from version_commit c where c.set_id=s.id)
          and not exists(select from change_set_submission u where u.set_id=s.id)
        returning s.id,s.revision,s.owner_id
      ), submitted as (
        insert into change_set_submission(set_id,revision,submitted_by,policy_pending)
        select id,revision,owner_id,true from legacy
        on conflict(set_id) do nothing
      )
      select set_id from action`.execute(db);
    if (!existing.rows.length) {
      const setId = await prepare(
        db,
        tenant,
        head.number,
        rule,
        current.first_version,
      );
      await sql`insert into change_set_submission(set_id,revision,submitted_by,policy_pending) values(${setId},1,${toolActor},true)`.execute(
        db,
      );
      const source = await expiryBaseline(db, head.number);
      const affected = denyImpact(source, { ...rule, enabled: false });
      record({
        ...identity,
        kind: "changeSets",
        action: "prepareExpiredDeny",
        subject: id,
        setId,
        reason: "Deny Rule expired on " + rule.expiryDate,
        result: "success",
        scopes: await affectedScopes(db, tenant, source.base.zones, affected),
      });
    }
    return;
  }
  const { base, snapshot } = await expiryBaseline(db, head.number);
  const expiryDate = rule.expiryDate;
  async function notice(
    kind: "upcoming" | "held",
    audience: string,
    target: string,
    reason: string | null = null,
  ) {
    const receipt =
      await sql`insert into rule_expiry_notice (tenant_id,rule_id,expiry_date,kind,audience,recipient_id,reason)
      values (${tenant},${id},${expiryDate},${kind},${audience},${target},${reason}) on conflict do nothing returning 1`.execute(
        db,
      );
    return receipt.rows.length;
  }
  if (rule.expiryDate > today) {
    let recorded = await notice("upcoming", rule.owner.kind, rule.owner.id);
    const inventory = snapshot?.inventory ?? {
      applicationGatewayV2SubnetIds: [],
      outsideZonePrefixes: [],
    };
    const zones = destinationZones(
      rule,
      resolveCoverage(base, inventory),
      !snapshot,
    );
    for (const zone of zones)
      recorded += await notice("upcoming", "zoneEditors", zone);
    if (recorded)
      record({
        ...identity,
        kind: "automatic",
        action: "notifyRuleExpiry",
        subject: id,
        reason: "Rule expires on " + expiryDate,
        result: "recorded",
        scopes: zoneScopes(base.zones.filter((z) => zones.has(z.id))),
      });
    return;
  }
  const candidate = {
    ...base,
    rules: base.rules.map((r) => (r.id === id ? { ...r, enabled: false } : r)),
  };
  const translation =
    snapshot &&
    translateDraft({
      baseline: base,
      candidate,
      stored: snapshot,
      edits: [],
      engineReview: "carry",
    });
  const next = translation?.snapshot;
  const policy = await readToolPaths(db, tenant);
  const impact =
    snapshot &&
    next &&
    evaluateToolPaths(snapshot, next, [
      ...(settings.paths ?? []),
      ...policy.additions,
    ]);
  const hold = impact ? impact.hold : "missingTranslation";
  const scopes = [
    ...editScopes(base, [rule], snapshot?.inventory),
    ...zoneScopes(
      base.zones.filter((z) =>
        translation?.preview.affectedZoneIds.includes(z.id),
      ),
    ),
  ];
  if (hold || !next) {
    const ownerNotice = await notice(
      "held",
      rule.owner.kind,
      rule.owner.id,
      hold,
    );
    const adminNotice = await notice("held", "instanceAdmins", tenant, hold);
    if (ownerNotice || adminNotice)
      record({
        ...identity,
        kind: "automatic",
        action: "holdRuleExpiry",
        subject: id,
        reason: hold ?? "missingTranslation",
        result: "pending",
        scopes,
      });
    return;
  }
  await lockPublicationAuthors(db, tenant, toolActor);
  await publicationLock.execute(db);
  const setId = await prepare(
    db,
    tenant,
    head.number,
    rule,
    current.first_version,
  );
  // Preserve Folder layout and every other stored Rule base value verbatim.
  const values = (
    await versionEntities(
      db,
      head.number,
      await ruleBaseIntervals(db),
    ).execute()
  ).map((row) =>
    row.kind === "rule" && row.id === id
      ? { ...row, value: { ...row.value, enabled: false } }
      : row,
  );
  const number = await nextVersionNumber(db, head.number);
  await publishVersion(
    db,
    number,
    { id: toolActor, name: "Rule expiry" },
    {
      setId,
      token: randomUUID(),
      revision: 1,
      description: `Disable expired allow Rule ${id}`,
    },
    values,
    await publicationFacts(
      db,
      { ...settings, tenantId: tenant, approvalLevel: level },
      next,
      policy.additions,
    ),
    reviewToolPaths(setId, 1, policy, settings.paths ?? []).reviewKey,
    next,
    record,
    {
      carryEnvironmentIds: base.zones
        .filter((z) => translation.preview.affectedZoneIds.includes(z.id))
        .map((z) => z.environmentId),
    },
    // Without the changes of a new engine, disabling an allow Rule only
    // closes traffic, also where unknown ASG members leave no proof.
    !translation.carriedZoneIds?.length ||
      Boolean(closingAdoptEnvironments(translation)),
  );
  record({
    ...identity,
    kind: "commits",
    action: "commit",
    subject: "V" + String(number) + " · " + setId,
    setId,
    reason: "Disable expired allow Rule " + id,
    result: "success",
    scopes,
  });
}

export async function runRuleExpiry(
  db: Db,
  settings: ExpirySettings,
  now = new Date(),
) {
  const today = now.toISOString().slice(0, 10);
  const due = await sql<{
    id: string;
  }>`select id from rule_base_value where kind='rule' and end_version is null
    and value->>'enabled'='true' and value ? 'expiryDate'
    and value->>'expiryDate' <= to_char(${today}::date+14,'YYYY-MM-DD') order by id`.execute(
    db,
  );
  const errors: unknown[] = [];
  for (const { id } of due.rows) {
    try {
      await retryPublication(() =>
        auditTransaction(db, (trx, record) =>
          processRule(trx, settings, id, today, record),
        ),
      );
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length)
    throw new AggregateError(errors, "Rule expiry processing failed");
}

export async function expiryReport(db: Db, tenant: string) {
  const notices =
    await sql`select rule_id as "ruleId",expiry_date::text as "expiryDate",kind,reason,case when kind='held' then 'high' else 'info' end as severity,audience,recipient_id as "recipientId"
     , case when audience in ('user','group') then
      case when recipient_id ~* '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$' then 'pendingDirectory' else 'unresolvedOwner' end
      else 'scope' end as "targetStatus" from rule_expiry_notice where tenant_id=${tenant} order by rule_id,expiry_date,kind,audience,recipient_id`.execute(
      db,
    );
  const { rows: overdueRules } = await sql<{
    id: string;
    name: string;
    expiryDate: string;
  }>`select id,value->>'name' as name,value->>'expiryDate' as "expiryDate"
    from rule_base_value where kind='rule' and end_version is null and value->>'enabled'='true'
      and value->>'action'='allow' and value->>'expiryDate'<=to_char(clock_timestamp() at time zone 'UTC','YYYY-MM-DD')
      and exists(select from instance_recovery where since is not null)
    order by value->>'expiryDate',id`.execute(db);
  return {
    notices: notices.rows,
    prepared: await liveProposals(db, tenant),
    overdueRules,
  };
}

function latestVersion(db: Db) {
  return db
    .selectFrom("rule_base_version")
    .select("number")
    .orderBy("number", "desc")
    .limit(1)
    .executeTakeFirstOrThrow();
}

async function liveProposals(db: Db, tenant: string) {
  return (
    await sql<{
      setId: string;
      ruleId: string;
      baseVersion: number;
      proposedRule: Rule;
    }>`select s.id as "setId",a.rule_id as "ruleId",s.base_version as "baseVersion",op.value as "proposedRule"
    from rule_expiry_action a join change_set s on s.id=a.set_id join rule_operation op on op.set_id=s.id
    join rule_base_value r on r.kind='rule' and r.id=a.rule_id and r.first_version=a.rule_version and r.end_version is null
    where a.tenant_id=${tenant} and s.owner_id=${toolActor} and not s.discarded
    and not exists(select from version_commit v where v.set_id=s.id) and op.value->>'action'='deny' order by a.rule_id`.execute(
      db,
    )
  ).rows;
}

export function expiryProposalsFor(db: Db, tenant: string, actor: AccessActor) {
  return db.transaction().execute(async (trx) => {
    await lockAccess(trx);
    const grants = await sessionGrants(trx, tenant, actor, true);
    if (!hasRole(grants, "editor")) return [];
    // Keep the proposal list, translation and current Scope tree on the same head.
    await trx
      .selectFrom("instance_commit_policy")
      .select("approval_level")
      .where("singleton", "=", true)
      .forShare()
      .executeTakeFirstOrThrow();
    const proposals = await liveProposals(trx, tenant);
    if (!proposals.length || hasRole(grants, "admin", ["instance"]))
      return proposals;
    const source = await expiryBaseline(trx, (await latestVersion(trx)).number);
    const eligible = [];
    for (const proposal of proposals) {
      const affected = denyImpact(source, proposal.proposedRule);
      if (
        await canClaimExpiry(
          trx,
          tenant,
          proposal.setId,
          grants,
          source.base.zones,
          affected,
        )
      )
        eligible.push(proposal);
    }
    return eligible;
  });
}

export async function waitingExpiryProposals(
  db: Db,
  tenant: string,
  grants: Awaited<ReturnType<typeof sessionGrants>>,
  ready: ReadonlySet<string>,
  includeUnsubmitted = false,
) {
  const proposals = await liveProposals(db, tenant);
  if (!proposals.length) return [];
  const source = await expiryBaseline(db, (await latestVersion(db)).number);

  const waiting = [];
  for (const proposal of proposals) {
    const id = proposal.setId;
    const escalated = await expiryEscalated(db, tenant, id);
    if (!includeUnsubmitted && !escalated && !ready.has(id)) continue;
    const affected = denyImpact(source, proposal.proposedRule);
    if (
      await canClaimExpiry(
        db,
        tenant,
        id,
        grants,
        source.base.zones,
        affected,
        escalated,
        includeUnsubmitted,
      )
    )
      waiting.push({
        id,
        kind: escalated
          ? ("expiryEscalated" as const)
          : ("expiryCommit" as const),
        canTakeOver: true,
        canDismiss: escalated,
      });
  }
  return waiting;
}

export async function expiryNoticesFor(
  db: Db,
  tenant: string,
  actor: AccessActor,
) {
  return (
    await sql<{
      ruleId: string;
      expiryDate: string;
      kind: "upcoming" | "held";
      reason: string | null;
    }>`with recursive principal as (
    ${activePrincipal(tenant, actor)}
  ), editors(scope,role) as (
    select a.scope,a.role from scope_assignment a cross join principal p
      where a.tenant_id=${tenant} and a.role in ('editor','approver','admin')
      and (a.scope='instance' or exists(select 1 from access_scope n where n.key=a.scope and n.tenant_id=a.tenant_id))
      and ((a.kind=p.kind and a.principal_id::text=lower(p.object_id))
        or (a.kind='group' and a.principal_id::text=any(p.groups)))
    union select n.key,e.role from access_scope n join editors e on e.scope=n.parent where n.tenant_id=${tenant}
  )
    select distinct rule_id as "ruleId",expiry_date::text as "expiryDate",notice.kind,reason
    from rule_expiry_notice notice cross join principal p where tenant_id=${tenant} and (
      (audience='user' and p.kind='user' and lower(recipient_id)=lower(p.object_id))
      or (audience='group' and lower(recipient_id)=any(p.groups))
      or (audience='zoneEditors' and (p.instance_admin or exists(select 1 from editors where scope='instance') or 'zone:'||recipient_id in (select scope from editors)))
      or (audience='instanceAdmins' and (p.instance_admin or exists(select 1 from editors where scope='instance' and role='admin')))
    ) order by "expiryDate","ruleId",notice.kind`.execute(db)
  ).rows;
}

// A notice is the receipt of an announcement. The Inbox resolves its audience
// again from the current Rule owner, Coverage and Scopes (ADR 0012). The
// owner counts only where the producer addressed the owner. A Policy denial
// stays while the tool's Submit of that Rule interval remains blocked. Any
// other hold ends once the tool has prepared that interval's Change set.
export async function currentExpiryNoticesFor(
  db: Db,
  tenant: string,
  actor: AccessActor,
  access: CoverageAccess,
) {
  const notices = (
    await sql<{
      ruleId: string;
      expiryDate: string;
      kind: "upcoming" | "held";
      reason: string | null;
      owner: boolean;
    }>`select n.rule_id as "ruleId", n.expiry_date::text as "expiryDate", n.kind, min(n.reason) as reason,
    bool_or(n.audience in ('user','group') and case r.value#>>'{owner,kind}'
      when 'user' then p.kind='user' and lower(r.value#>>'{owner,id}')=lower(p.object_id)
      when 'group' then lower(r.value#>>'{owner,id}')=any(p.groups) else false end is true) as owner
    from rule_expiry_notice n join rule_base_value r on r.kind='rule' and r.id=n.rule_id and r.end_version is null
    cross join (${activePrincipal(tenant, actor, true)}) p
    where n.tenant_id=${tenant} and r.value->>'enabled'='true' and r.value->>'expiryDate'=to_char(n.expiry_date,'YYYY-MM-DD')
      and (n.reason is distinct from 'policyDenied' or exists(select from rule_expiry_action a
        join change_set s on s.id=a.set_id join change_set_submission u on u.set_id=s.id and u.revision=s.revision
        where a.tenant_id=n.tenant_id and a.rule_id=n.rule_id and a.rule_version=r.first_version and u.policy_pending
          and not s.discarded and not exists(select from version_commit v where v.set_id=s.id)))
      and (n.kind<>'held' or n.reason='policyDenied' or not exists(select from rule_expiry_action a
        where a.tenant_id=n.tenant_id and a.rule_id=n.rule_id and a.rule_version=r.first_version))
    group by n.rule_id,n.expiry_date,n.kind
    order by "expiryDate","ruleId",n.kind`.execute(db)
  ).rows;
  if (!notices.length) return [];
  const version = (await latestVersion(db)).number;
  const values = await baseline(db, version, {
    ids: notices.map((n) => n.ruleId),
    ruleOrder: false,
    kinds: ["zone", "address", "service", "serviceGroup"],
  });
  const stored = await db
    .selectFrom("version_translation")
    .select(["inventory", "internal_address_space"])
    .where("version", "=", version)
    .executeTakeFirst();
  const base = {
    ...values,
    internalAddressSpace: [
      ...(stored?.internal_address_space ?? defaultInternalAddressSpace),
    ],
  };
  const inventory = pinnedInventory(stored?.inventory, base.zones, []);
  const visible = access.instance
    ? undefined
    : readableRules(
        base,
        inventory,
        new Set(base.zones.filter(access.canReadZone).map((z) => z.id)),
        await authoredRules(db, tenant, actor.id, version),
        new Set(),
      ).visible;
  const rules = new Map(base.rules.map((r) => [r.id, r]));
  const nodes = await scopeNodes(db, tenant);
  const editable = new Set(
    base.zones
      .filter((z) =>
        hasRole(access.grants, "editor", committedZonePath(nodes, z)),
      )
      .map((z) => z.id),
  );
  let coverage: ReturnType<typeof resolveCoverage> | undefined;
  return notices.filter((n) => {
    if (visible && !visible.has(n.ruleId)) return false;
    if (n.owner) return true;
    if (n.kind === "held") return hasRole(access.grants, "admin", ["instance"]);
    const rule = rules.get(n.ruleId);
    coverage ??= resolveCoverage(base, stored?.inventory ?? inventory);
    return (
      rule &&
      [...destinationZones(rule, coverage, !stored)].some((id) =>
        editable.has(id),
      )
    );
  });
}

/** Take the tool's proposed deny edit into the human's ordinary private
 * workspace. Park the previous selection by rotating its pointer. */
export async function claimExpiryProposal(
  db: Db,
  tenant: string,
  actor: AccessActor & { name: string },
  setId: string,
  options: { management?: boolean; dismissal?: string; token?: string } = {},
) {
  const { dismissal, management } = options;
  if (dismissal !== undefined && !dismissal.trim()) return 422;
  const user = actor.id;
  return auditTransaction(db, async (trx, record) => {
    if ((await recoveryStatus(trx, "share")).mode !== "normal") return 409;
    await lockAccess(trx);
    const grants = await sessionGrants(trx, tenant, actor, true);
    if (!hasRole(grants, "editor")) return 403;
    await lockDraftAuthor(trx, tenant, actor);
    await lockDraftPublication(trx);
    const person = { tenant, id: user };
    await lockSelection(trx, person);
    const current = await trx
      .selectFrom("current_change_set")
      .select("set_id")
      .where("tenant_id", "=", tenant)
      .where("owner_id", "=", user)
      .executeTakeFirst();
    const proposal = (
      await sql<{
        owner: string;
        base: number;
        live: boolean;
        proposed: Rule;
      }>`select s.owner_id as owner,s.base_version as base,r.value || '{"enabled":false}'::jsonb as proposed, r.end_version is null as live
      from rule_expiry_action a join change_set s on s.id=a.set_id join rule_base_value r on r.kind='rule' and r.id=a.rule_id and r.first_version=a.rule_version
      where a.tenant_id=${tenant} and s.id=${setId} and r.value->>'action'='deny'
      and (s.owner_id=${toolActor} or (s.owner_id=${user} and s.id=${current?.set_id ?? null}::uuid))
      and (not s.discarded or (s.owner_id=${toolActor} and r.end_version is not null)) for update of s`.execute(
        trx,
      )
    ).rows[0];
    if (!proposal) return 404;
    // A tool proposal needs a human editor, as for Inventory Adopts.
    if ("kind" in actor && actor.kind === "servicePrincipal") return 403;
    const own = proposal.owner === user;
    if (!proposal.live)
      return own || hasRole(grants, "editor", ["instance"]) ? 409 : 404;
    const head = await latestVersion(trx);
    const source = await expiryBaseline(trx, head.number);
    const affected = denyImpact(source, proposal.proposed);
    // Waiting on the workspace or publication lock can outlast the Session or
    // its cached group membership. Recheck after translating the locked head.
    if (
      !(await canClaimExpiry(
        trx,
        tenant,
        setId,
        await sessionGrants(trx, tenant, actor, true),
        source.base.zones,
        affected,
        undefined,
        management,
      ))
    )
      return 404;
    if (
      options.token !== undefined &&
      (await selection(trx, person)).token !== options.token
    )
      return 409;
    if (dismissal !== undefined) {
      if (own || !(await expiryEscalated(trx, tenant, setId))) return 409;
      await trx
        .updateTable("change_set")
        .set({ discarded: true })
        .where("id", "=", setId)
        .execute();
      record({
        tenantId: tenant,
        actorId: user,
        actor: actor.name,
        kind: "changeSets",
        action: "dismissExpiredDeny",
        subject: setId,
        setId,
        reason: dismissal.trim(),
        result: "success",
        scopes: await affectedScopes(trx, tenant, source.base.zones, affected),
      });
      return 204;
    }
    if (own) return 200;
    await trx
      .updateTable("change_set")
      .set({
        owner_id: user,
        base_version: head.number,
        ...(head.number !== proposal.base && {
          revision: sql<number>`revision+1`,
        }),
      })
      .where("id", "=", setId)
      .execute();
    await selectDraft(trx, person, setId);
    record({
      tenantId: tenant,
      actorId: user,
      actor: actor.name,
      kind: "changeSets",
      action: "claimExpiredDeny",
      subject: setId,
      setId,
      reason: "Take expired deny Rule into private Change set",
      result: "success",
      scopes: await affectedScopes(trx, tenant, source.base.zones, affected),
    });
    return 200;
  });
}
