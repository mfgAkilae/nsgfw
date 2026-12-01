import { isDeepStrictEqual } from "node:util";
import { sql, type Kysely } from "kysely";
import { adminToolPathsSchema, ruleBaseSchema } from "@nsgfw/model";
import { hasRole } from "@nsgfw/model/access";
import {
  closingAdoptEnvironments,
  evaluateToolPaths,
  translateDraft,
  TranslationValidationError,
  type TranslationSnapshot,
} from "@nsgfw/engine";
import type { Database } from "./index.js";
import { inventoryActor } from "./inventory-delta.js";
import { validInventoryProposal } from "./inventory-flags.js";
import {
  applyMemberFacts,
  automaticExternalAsgs,
  driftedManagedAsgs,
  dualStackJoins,
  memberFacts,
  provenExternalFacts,
  referenceAdopt,
  referenceAdoptEnabled,
  switchesReference,
} from "./member-adopt.js";
import { readToolPaths } from "./tool-paths.js";
import { baseline } from "./rule-edits.js";
import { dropDeletedAdoptedAsgs } from "./deployment-members.js";
import {
  pinnedTranslation,
  loadPreviewSource,
  materializePreview,
} from "./draft-previews.js";
import { recoveryStatus } from "./instance-recovery.js";
import { auditTransaction, type AuditEvent } from "./audit-log.js";
import { lockAccess, sessionGrants, type AccessActor } from "./access.js";
import { lockDraftAuthor } from "./draft-author.js";
import { lockDraftPublication } from "./effective-operations.js";
import { escalatedToolSet, lockSelection, selectDraft } from "./change-sets.js";
import { approvalRequirements, missingApprovals } from "./approval-review.js";
import {
  ancillaryFacts,
  applyFacts,
  classifyFacts,
  inventoryDelta,
  type InventoryProposal,
  type Fact,
  type PollFacts,
} from "./inventory-delta.js";

type Db = Kysely<Database>;

export async function currentPolls(db: Db, tenant: string) {
  return (
    await sql<{
      environment: string;
      facts: PollFacts;
    }>`select e.id environment,p.facts from environment e join inventory_poll p on p.environment_id=e.id and p.revision=e.revision and p.available
    where e.tenant_id=${tenant} and e.inventory='verified' order by e.id`.execute(
      db,
    )
  ).rows;
}

export async function reconcileInventory(
  db: Db,
  tenant: string,
  environment: string,
  revision: number,
  poll: PollFacts,
  record: (event: AuditEvent) => void,
) {
  if (
    poll.asgCatalogComplete &&
    poll.facts.some((f) => f.kind === "externalAsg" && f.value?.owner)
  ) {
    const instance = await db
      .selectFrom("nsgfw_instance")
      .select("id")
      .executeTakeFirstOrThrow();
    poll = {
      ...poll,
      facts: poll.facts.filter(
        (f) =>
          f.kind !== "externalAsg" ||
          f.value?.owner?.toLowerCase() !== instance.id.toLowerCase(),
      ),
    };
  }
  await sql`insert into inventory_poll(environment_id,revision,facts) values(${environment},${revision},${JSON.stringify(poll)}::jsonb)
    on conflict(environment_id) do update set revision=excluded.revision,facts=excluded.facts,available=true,current_adopt=null,fallback_adopt=null`.execute(
    db,
  );
  if ((await recoveryStatus(db)).mode !== "normal") return;
  for (const id of await dropDeletedAdoptedAsgs(
    db,
    environment,
    poll.deletedAsgs ?? [],
  ))
    record({
      tenantId: tenant,
      actorId: "nsgfw",
      actor: "nsgfw",
      kind: "automatic",
      action: "adoptedAsgDeleted",
      subject: id,
      reason:
        "ARM shows the ASG adopted in place deleted before nsgfw marked it.",
      result: "removed",
      scopes: ["environment:" + environment],
    });
  const head = await db
    .selectFrom("rule_base_version")
    .select("number")
    .orderBy("number", "desc")
    .executeTakeFirstOrThrow();
  const pinned = await pinnedTranslation(db, head.number);
  const base = ruleBaseSchema.parse({
    ...(await baseline(db, head.number)),
    internalAddressSpace: pinned?.internalAddressSpace ?? undefined,
  });
  const stored = pinned?.stored ?? null;
  const original = stored?.inventory ?? {
    outsideZonePrefixes: [],
    applicationGatewayV2SubnetIds: [],
  };
  const { changes } = inventoryDelta(original, base.zones, environment, poll);
  const held = new Set(
    (
      await sql<{
        zone: string;
      }>`select zone from inventory_zone_flag where tenant_id=${tenant}`.execute(
        db,
      )
    ).rows.map((r) => r.zone),
  );
  const translate = (facts: Fact[]) =>
    translateDraft({
      baseline: base,
      candidate: applyMemberFacts(base, facts),
      stored,
      inventoryAdopt: true,
      engineReview: "ordinary",
      candidateInventory: applyFacts(original, base.zones, facts),
      edits: [],
    });
  function review(facts: Fact[]) {
    try {
      const translation = translate(facts);
      return { translation, zones: translation.preview.affectedZoneIds };
    } catch (error) {
      if (!(error instanceof TranslationValidationError)) throw error;
      const failed = new Set(
        error.findings
          .filter((f) => f.severity === "error")
          .map((f) => f.managedNsgId.toLowerCase()),
      );
      return {
        findings: error.findings,
        zones: base.zones
          .filter((z) => failed.has(z.managedNsgId.toLowerCase()))
          .map((z) => z.id)
          .sort(),
      };
    }
  }
  // A Commit of the tool must not close a Tool path (ADR 0008). Check the
  // paths the head Version recorded and the current additions, unless the
  // Rule base already holds one without any observed change.
  const paths = await automaticToolPaths(db, tenant, head.number);
  const holdsPath = (translation: ReturnType<typeof translate>) =>
    evaluateToolPaths(translation.previous, translation.snapshot, paths)
      .hold !== null;
  let checkPaths = !!stored && paths.length > 0;
  if (checkPaths)
    try {
      checkPaths = !holdsPath(translate([]));
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      checkPaths = false;
    }
  // An External ASG whose observation changed, and a Managed ASG with open
  // Drift, are matched by their references with members the Version does not
  // record yet.
  const enabled = await referenceAdoptEnabled(db);
  const unsettled = [
    ...changes.flatMap((f) => (f.kind === "externalAsg" ? [f.id] : [])),
    ...(enabled ? await driftedManagedAsgs(db, tenant) : []),
  ];
  const references = enabled
    ? classifyFacts(
        { baseline: base, stored },
        [
          ...changes.filter((f) => switchesReference(original, f)),
          ...dualStackJoins(original, base.addresses, changes),
        ].filter((f) =>
          referenceAdopt({ baseline: base, stored }, [f], unsettled),
        ),
      ).impactful
    : [];
  const referencesHold = (facts: readonly Fact[]) => {
    const own = facts.filter((f) => references.includes(f));
    return (
      !own.length || referenceAdopt({ baseline: base, stored }, own, unsettled)
    );
  };
  // A missing selector must not hold up independent Zones in the same poll.
  // An automatic Adopt also leaves out a fact that fails validation or holds
  // a Tool path, so only that fact waits for a person.
  function select(groups: readonly Fact[][], automatic = false) {
    let eligible: Fact[] = [];
    let reviewed: ReturnType<typeof review> | undefined;
    function include(group: Fact[]) {
      if (!group.length) return;
      const facts = eligible.concat(group);
      try {
        const next = review(facts);
        if (
          !next.zones.some((id) => held.has(id)) &&
          !(
            automatic &&
            (next.findings ||
              (checkPaths && holdsPath(next.translation)) ||
              !referencesHold(facts))
          )
        ) {
          eligible = facts;
          reviewed = next;
          return;
        }
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
      }
      if (group.length > 1) {
        const middle = Math.floor(group.length / 2);
        include(group.slice(0, middle));
        include(group.slice(middle));
      }
    }
    for (const group of groups) include(group);
    return { eligible, reviewed };
  }
  // The automatic Adopt cases go first and leave an Adopt that waits for
  // Approval open, so a deleted member never waits for an approver. Deleted
  // members go ahead of changed IPs, both ahead of External ASG members, and
  // those ahead of private endpoint switches and dual-stack members.
  const members = memberFacts(base.addresses, environment, poll);
  const external = automaticExternalAsgs(base.addresses);
  const followed = provenExternalFacts(
    original,
    poll,
    changes.filter((f) => f.kind === "externalAsg" && external.has(f.id)),
  );
  const candidates = [
    members.filter((f) => f.kind === "member" && !f.value),
    members.filter((f) => f.kind === "member" && f.value),
    followed.length
      ? classifyFacts({ baseline: base, stored }, followed).impactful
      : [],
    references,
  ];
  const automatic = select(candidates, true);
  const proposal: InventoryProposal | undefined =
    automatic.reviewed &&
    !automatic.reviewed.findings &&
    automatic.eligible.length
      ? {
          automatic: true,
          environment,
          facts: automatic.eligible,
          zones: automatic.reviewed.zones,
        }
      : undefined;
  const heldBack = candidates
    .flat()
    .some((f) => !automatic.eligible.includes(f));
  // How long the Environment has had an automatic Adopt open, across the
  // newer observations that replaced it.
  const [chain] = (
    await sql<{
      since: Date | null;
      overdue: boolean;
    }>`select case when o.since is not null then least(p.automatic_since,o.since) end since,
      coalesce(least(p.automatic_since,o.since)<=clock_timestamp()-${automaticAdoptStall}::interval and o.since is not null,false) overdue
      from inventory_poll p,lateral (select min(u.submitted_at) since from change_set s join change_set_submission u on u.set_id=s.id
        where s.tenant_id=${tenant} and s.owner_id=${inventoryActor} and s.inventory_adopt->>'environment'=${environment}
        and s.inventory_adopt @> '{"automatic":true}'::jsonb and not s.discarded
        and not exists(select from version_commit c where c.set_id=s.id)) o
      where p.environment_id=${environment}`.execute(db)
  ).rows;
  const dismissed = async (value: InventoryProposal) =>
    (
      await sql`select from change_set s
        where s.tenant_id=${tenant} and s.discarded and s.inventory_adopt=${JSON.stringify(value)}::jsonb
        and exists(select from audit_entry a where a."setId"=s.id and a.action='dismissToolChangeSet' and a.result='success')`.execute(
        db,
      )
    ).rows.length > 0;
  // An automatic Adopt can hang on a Tool path hold, missing ASG Writer
  // evidence or a failing publication. Once the Environment has had one open
  // for an hour, or it is escalated or dismissed, or it leaves a fact out, the
  // other changes go ahead as an Adopt that waits for Approval.
  const stalled =
    !!proposal &&
    (!!chain?.overdue ||
      (await dismissed(proposal)) ||
      (
        await sql`select from change_set s where s.tenant_id=${tenant} and s.owner_id=${inventoryActor}
          and not s.discarded and not exists(select from version_commit c where c.set_id=s.id)
          and s.inventory_adopt=${JSON.stringify(proposal)}::jsonb and ${escalatedToolSet}`.execute(
          db,
        )
      ).rows.length > 0);
  // A stalled automatic Adopt that carries part of an observed change, such
  // as a dual-stack member without the other changes of its ASG, no longer
  // holds back the rest of that change.
  const observed = [...changes, ...members];
  const taken = new Set(
    proposal?.facts.flatMap((f) =>
      stalled && !observed.some((o) => isDeepStrictEqual(o, f)) ? [] : [f.id],
    ),
  );
  const { eligible, reviewed } =
    proposal && !stalled && !heldBack
      ? { eligible: [], reviewed: undefined }
      : select([[...changes, ...members].filter((f) => !taken.has(f.id))]);
  let ordinary: InventoryProposal | undefined;
  if (
    reviewed &&
    (reviewed.findings ||
      reviewed.translation.preview.nsgs.length ||
      eligible.some((f) => f.kind === "member"))
  ) {
    const impactful = [
      ...classifyFacts(
        { baseline: base, stored },
        eligible.filter((f) => f.kind !== "member"),
      ).impactful,
      ...eligible.filter((f) => f.kind === "member"),
    ];
    let facts = eligible;
    try {
      const isolated = review(impactful);
      if (
        reviewed.findings
          ? isDeepStrictEqual(isolated.findings, reviewed.findings)
          : isDeepStrictEqual(
              isolated.translation?.snapshot.nsgs,
              reviewed.translation.snapshot.nsgs,
            )
      )
        facts = impactful;
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
    ordinary = {
      environment,
      facts,
      zones: reviewed.zones,
      ...(reviewed.findings
        ? { validationFindings: reviewed.findings }
        : closingAdoptEnvironments(reviewed.translation) && {
            closesOnly: true as const,
          }),
    };
  }
  // The current Adopt, and the one that goes ahead of a stalled automatic one
  // or carries what it left out.
  const proposals = (
    [
      ["current_adopt", proposal ?? ordinary],
      ["fallback_adopt", proposal && ordinary],
    ] as const
  ).flatMap(([column, value]) => (value ? [{ column, value }] : []));
  const open = await sql<{
    id: string;
    owner_id: string;
    inventory_adopt: InventoryProposal;
  }>`select id,owner_id,inventory_adopt from change_set s where tenant_id=${tenant} and inventory_adopt->>'environment'=${environment} and not discarded
    and not exists(select from version_commit c where c.set_id=s.id) order by (owner_id=${inventoryActor}),s.id for no key update`.execute(
    db,
  );
  const matching = new Map<string, string>();
  for (const row of open.rows) {
    const match = proposals.find(
      (p) =>
        !matching.has(p.column) &&
        isDeepStrictEqual(p.value, row.inventory_adopt),
    );
    if (match) matching.set(match.column, row.id);
    else if (
      row.owner_id === inventoryActor &&
      !(proposal && !ordinary && !row.inventory_adopt.automatic)
    )
      await sql`update change_set set discarded=true where id=${row.id}`.execute(
        db,
      );
  }
  const adopts = new Map<string, string>();
  for (const { column, value } of proposals) {
    let id = matching.get(column);
    if (!id) {
      if (await dismissed(value)) continue;
      id = await prepareAdopt(db, tenant, head.number, value, record);
    }
    adopts.set(column, id);
    await sql`update inventory_poll set ${sql.ref(column)}=${id} where environment_id=${environment}`.execute(
      db,
    );
  }
  // The first hung automatic Adopt of the chain alerts once.
  const current = proposal && adopts.get("current_adopt");
  await sql`update inventory_poll set automatic_since=${current ? sql`coalesce(${chain?.since ?? null}::timestamptz,clock_timestamp())` : null},
    stalled_adopt=${current && chain?.overdue ? sql`coalesce(stalled_adopt,${current}::uuid)` : null}
    where environment_id=${environment}`.execute(db);
}

/** The Tool paths a Commit of the tool must keep open: those the Version
 * recorded from the deployment, with the current additions. */
async function automaticToolPaths(db: Db, tenant: string, version: number) {
  const { rows } = await sql<{
    value: unknown;
  }>`select value from version_fact where kind='setting' and id='deploymentToolPaths'
    and first_version<=${version} and (end_version is null or end_version>${version})`.execute(
    db,
  );
  const deployment = adminToolPathsSchema.shape.additions.safeParse(
    rows[0]?.value,
  );
  return [
    ...(deployment.success ? deployment.data : []),
    ...(await readToolPaths(db, tenant)).additions,
  ];
}

/** How long an automatic Adopt may wait before the other changes go ahead. */
const automaticAdoptStall = "1 hour";

async function prepareAdopt(
  db: Db,
  tenant: string,
  base: number,
  proposal: InventoryProposal,
  record: (event: AuditEvent) => void,
) {
  await sql`insert into user_preferences(tenant_id,object_id) values(${tenant},${inventoryActor}) on conflict do nothing`.execute(
    db,
  );
  const {
    rows: [set],
  } = await sql<{
    id: string;
  }>`insert into change_set(tenant_id,owner_id,base_version,revision,description,inventory_adopt)
    values(${tenant},${inventoryActor},${base},1,'Adopt Azure inventory',${JSON.stringify(proposal)}::jsonb) returning id`.execute(
    db,
  );
  if (!set) throw new Error("Missing inventory Adopt Change set");
  await sql`insert into change_set_submission(set_id,revision,submitted_by,policy_pending) values(${set.id},1,${inventoryActor},true)`.execute(
    db,
  );
  record({
    tenantId: tenant,
    actorId: inventoryActor,
    actor: "Azure inventory",
    kind: "changeSets",
    action: "prepareInventoryAdopt",
    setId: set.id,
    subject: set.id,
    result: "success",
    reason: proposal.validationFindings
      ? "Observed inventory changes blocked NSG translation"
      : proposal.automatic
        ? proposal.facts.some((f) => f.kind === "subnet")
          ? "Observed inventory changes proposed for automatic adoption"
          : "Observed ASG member changes proposed for automatic adoption"
        : "Observed inventory changes translated NSGs",
    scopes: proposal.zones.map((id) => "zone:" + id),
  });
  return set.id;
}

export async function neutralSnapshot(
  db: Db,
  tenant: string,
  snapshot: TranslationSnapshot,
  protectedIds: ReadonlySet<string>,
) {
  let result = snapshot;
  for (const { environment, facts } of await currentPolls(db, tenant)) {
    const input = { baseline: result.base, stored: result };
    const { changes } = inventoryDelta(
      result.inventory,
      result.base.zones,
      environment,
      facts,
    );
    const { neutral, inventory } = classifyFacts(
      input,
      changes.filter((f) => !protectedIds.has(f.id)),
    );
    if (neutral.length)
      result = translateDraft({
        ...input,
        candidate: result.base,
        candidateInventory: inventory,
        edits: [],
      }).snapshot;
    result = {
      ...result,
      inventory: ancillaryFacts(
        result.inventory,
        result.base.zones,
        environment,
        facts,
      ),
    };
  }
  return result;
}

export function claimInventoryProposal(
  db: Db,
  tenant: string,
  actor: AccessActor & { name: string },
  id: string,
) {
  return auditTransaction(db, async (trx, record) => {
    if ("kind" in actor && actor.kind === "servicePrincipal") return 403;
    if ((await recoveryStatus(trx, "share")).mode !== "normal") return 409;
    await lockAccess(trx);
    await lockDraftAuthor(trx, tenant, actor);
    await lockDraftPublication(trx);
    const person = { tenant, id: actor.id };
    await lockSelection(trx, person);
    const {
      rows: [set],
    } = await sql<{
      revision: number;
      closing_path: boolean;
      inventory_adopt: InventoryProposal;
    }>`select s.revision,s.inventory_adopt,
      exists(select from change_set_preview p where p.set_id=s.id and p.revision=s.revision and p.result#>>'{toolPaths,hold}'='closingToolPath') closing_path from change_set s join change_set_submission u on u.set_id=s.id and u.revision=s.revision and not u.policy_pending
      where s.id=${id} and s.tenant_id=${tenant} and s.owner_id=${inventoryActor} and s.inventory_adopt is not null and not s.discarded and not exists(select from version_commit where set_id=s.id) for update of s`.execute(
      trx,
    );
    if (!set) return 404;
    const source = await loadPreviewSource(trx, {
      set_id: id,
      revision: set.revision,
    });
    if (!source) return 404;
    const draft = materializePreview(source);
    const requirements = await approvalRequirements(
      trx,
      tenant,
      draft,
      translateDraft(draft),
    );
    const manual = set.closing_path
      ? requirements
      : requirements.filter((r) => r.level === "none");
    const coversManualScopes = async () => {
      const grants = await sessionGrants(trx, tenant, actor, true);
      return manual.every((r) => hasRole(grants, "editor", r.path));
    };
    if (!manual.length || !(await coversManualScopes())) return 404;
    if (
      !(await validInventoryProposal(trx, tenant, id)) ||
      (await missingApprovals(trx, tenant, id, set.revision, requirements))
        .length
    )
      return 409;
    if (!(await coversManualScopes())) return 404;
    await sql`update change_set set owner_id=${actor.id} where id=${id}`.execute(
      trx,
    );
    await selectDraft(trx, person, id);
    record({
      tenantId: tenant,
      actorId: actor.id,
      actor: actor.name,
      kind: "changeSets",
      action: "claimInventoryAdopt",
      subject: id,
      setId: id,
      reason: "Take over inventory Adopt",
      result: "success",
      scopes: manual.map((r) => r.scope),
    });
    return 200;
  });
}
