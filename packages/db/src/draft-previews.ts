import { pendingManagedAsgMembers } from "./deployment-managed-asg.js";
import { readManagedAsgWriterScopes, workloadCatalog } from "./managed-asg.js";
import { previewRuleBase } from "./rule-base-validation.js";
import { applyFacts, type InventoryProposal } from "./inventory-delta.js";
import { applyMemberFacts } from "./member-adopt.js";
import {
  pinnedTranslation,
  previewTranslationReader,
} from "./pinned-translation.js";
export { pinnedTranslation } from "./pinned-translation.js";
import { snapshotPolicy, type ReviewedImport } from "@nsgfw/engine";
import { sql, type Kysely, type JSONColumnType } from "kysely";
import { readToolPaths, reviewToolPaths } from "./tool-paths.js";
import { ruleBaseSchema, rulesAgainstCatalog } from "@nsgfw/model";
import type {
  DraftInput,
  Flow,
  DraftPreview,
  PreviewEdit,
  WriteState,
} from "@nsgfw/engine";
import {
  engineVersion,
  previewSummary,
  type PreviewSummary,
} from "@nsgfw/engine";
import type { ArmTarget } from "@nsgfw/model/environments";
import type { NetworkObservation } from "@nsgfw/model/inventory";
import type { Database } from "./index.js";
import { ruleOperations, objectOperations } from "./effective-operations.js";
import {
  isRetainedRuleBase,
  publishedRuleBaseReader,
} from "./published-rule-base.js";
import {
  deployedMembers,
  deployedResources,
  previewDeployedMembersReader,
  previewDeployedResourcesReader,
} from "./preview-deployed-state.js";
import {
  adoptedAsgSeeds,
  adoptsInPlace,
  confirmedMembership,
  currentPins,
  subscriptionOwners,
  withAdoptedSeeds,
} from "./deployment-members.js";
import { baseline } from "./version-values.js";
import { participant } from "./change-sets.js";
import { folderOperations, versionFolders } from "./folder-layout.js";
import { replayRules } from "./rule-operations.js";
import { externalAsgPins } from "./external-asg.js";
import { applyObject } from "./object-edits.js";
import {
  zoneOperations,
  pinnedInventory,
  replayZones,
} from "./zone-onboarding.js";

type Db = Kysely<Database>;
export interface PreviewTables {
  deployed_state: {
    environment_id: string;
    resource_id: string;
    kind: "subnet" | "nsg";
    /** Dispatcher readback of value. Set atomically after observing the target. */
    confirmed_at: Date | null;
    arm_state: JSONColumnType<
      ArmTarget | null,
      string | null | undefined,
      string | null
    >;
    value: JSONColumnType<
      WriteState["nsgs"][number] | WriteState["subnets"][number]
    >;
  };
  version_translation: {
    version: number;
    inventory: JSONColumnType<NonNullable<DraftInput["stored"]>["inventory"]>;
    nsgs: JSONColumnType<NonNullable<DraftInput["stored"]>["nsgs"]>;
    usage: JSONColumnType<NonNullable<DraftInput["stored"]>["usage"]>;
    placements: JSONColumnType<
      NonNullable<NonNullable<DraftInput["stored"]>["placements"]> | null,
      string | null | undefined,
      string | null
    >;
    internal_address_space: JSONColumnType<
      readonly string[] | null,
      string | null | undefined,
      string | null
    >;
  };
}
export interface PreviewClaim {
  set_id: string;
  revision: number;
  claim: string;
}

export async function claimPreview(db: Db) {
  const { rows } = await sql<PreviewClaim>`with due as (
    select set_id from preview_request where due_at <= clock_timestamp()
      and (claim is null or claim_until <= clock_timestamp())
    order by due_at,set_id limit 1 for update skip locked
  ) update preview_request r set claim=gen_random_uuid(),claim_until=clock_timestamp()+interval '15 seconds'
    from due where r.set_id=due.set_id returning r.set_id,r.revision,r.claim`.execute(
    db,
  );
  return rows[0];
}
export async function renewPreview(db: Db, claim: PreviewClaim) {
  const result =
    await sql`update preview_request set claim_until=clock_timestamp()+interval '15 seconds'
    where set_id=${claim.set_id} and revision=${claim.revision} and claim=${claim.claim} returning set_id`.execute(
      db,
    );
  return result.rows.length === 1;
}
export function releasePreview(db: Db, claim: PreviewClaim) {
  return sql`update preview_request set claim=null,claim_until=null,due_at=clock_timestamp()+interval '1 second'
    where set_id=${claim.set_id} and claim=${claim.claim}`.execute(db);
}
export async function finishPreview(
  db: Db,
  claim: PreviewClaim,
  artifact: DraftPreview,
) {
  // Match the revision trigger's lock order so publication can race edits or
  // Rebase. A stale worker cannot delete the current revision's request.
  const result = await sql`with current_set as materialized (
    select id,base_version from change_set where id=${claim.set_id} and revision=${claim.revision} and not discarded for share
  ), owned as (
    delete from preview_request q using current_set s
    where q.set_id=s.id and q.claim=${claim.claim} and q.revision=${claim.revision}
    returning q.set_id,q.revision
  ) insert into change_set_preview(set_id,revision,read_zone_operations,read_history_operations,read_import_operations,read_folder_operations,read_inventory_adopt,read_external_asgs,read_managed_asgs,read_asg_auto_adopt,read_member_writes,read_member_barriers,result,summary) select set_id,revision,true,true,true,true,true,true,true,true,true,true,${JSON.stringify(artifact)}::jsonb,${JSON.stringify(previewSummary(artifact))}::jsonb
    || jsonb_build_object('readBaseVersion',(select base_version from current_set),'reviewEngine',${engineVersion}::text) from owned on conflict do nothing returning set_id`.execute(
    db,
  );
  return result.rows.length === 1;
}

export async function currentPreview(
  db: Db,
  tenant: string,
  author: string,
  allowShared = true,
) {
  const { rows } = await sql<{
    setId: string;
    schedule: { id: string; at: string } | null;
    revision: number;
    token: string;
    base: number;
    historyAction: "restore" | "revert" | null;
    historyVersion: number | null;
    editCount: number;
    owned: boolean;
    description: string;
    ticket: string;
    conflicts: number;
    affectedZoneIds: string[] | null;
    summary: PreviewSummary | null;
  }>`
    select s.id as "setId",s.description,s.ticket,(select jsonb_build_object('id',q.id,'at',q.due_at,'afterRetranslation',q.after_retranslation) from scheduled_commit q where q.set_id=s.id) as schedule,s.owner_id=${author} as owned,s.revision,c.token,s.base_version as base,p.summary-'readBaseVersion'-'reviewEngine' as summary,s.history_action as "historyAction",s.history_version as "historyVersion",
      p.result #> '{preview,affectedZoneIds}' as "affectedZoneIds",
      (select count(*)::integer from rebase_conflict where set_id=s.id and resolved_revision is null) as conflicts,
      coalesce((p.summary->>'edits')::integer,(
        (select count(*) from zone_operation where set_id=s.id)+
        (select count(*) from rule_operation where set_id=s.id)+
        (select count(*) from internal_space_operation where set_id=s.id)+
        (select count(*) from folder_operation where set_id=s.id)+
        (select count(*) from object_operation where set_id=s.id))::integer) as "editCount" from current_change_set c
    join change_set s on s.id=c.set_id left join change_set_preview p on p.set_id=s.id and p.revision=s.revision
    where c.tenant_id=${tenant} and c.owner_id=${author} and not s.discarded and ${participant({ tenant, id: author }, allowShared)}`.execute(
    db,
  );
  const row = rows[0];
  return row
    ? {
        setId: row.setId,
        base: row.base,
        ...(row.schedule && { schedule: row.schedule }),
        revision: row.revision,
        ...(row.historyAction &&
          row.historyVersion !== null && {
            history: { action: row.historyAction, version: row.historyVersion },
          }),
        editCount: row.editCount,
        owned: row.owned,
        description: row.description,
        ticket: row.ticket,
        conflicts: row.conflicts,
        summary: row.summary,
        affectedZoneIds: row.affectedZoneIds,
        token: JSON.stringify([row.token, row.base]),
      }
    : null;
}
export async function readDraftPreview(
  db: Db,
  tenant: string,
  author: string,
  setId: string,
  revision: number,
  allowShared = true,
) {
  const { rows } = await sql<{
    id: string;
    revision: number;
    result: DraftPreview | null;
  }>`
    select s.id,${revision}::integer revision,p.result from change_set s
    left join change_set_preview p on p.set_id=s.id and p.revision=${revision}
    where ${participant({ tenant, id: author }, allowShared)} and s.id=${setId}
      and (p.set_id is not null or (not s.discarded and s.revision=${revision}))`.execute(
    db,
  );
  return rows[0];
}

export function loadPreview(
  db: Db,
  claim: Pick<PreviewClaim, "set_id" | "revision">,
  deployment: readonly Flow[] = [],
  readTranslation?: ReturnType<typeof previewTranslationReader>,
  readBase?: ReturnType<typeof publishedRuleBaseReader>,
  readDeployed?: ReturnType<typeof previewDeployedResourcesReader>,
  readMembers?: ReturnType<typeof previewDeployedMembersReader>,
) {
  return db
    .transaction()
    .setIsolationLevel("repeatable read")
    .execute((trx) =>
      loadPreviewSource(
        trx,
        claim,
        deployment,
        readTranslation,
        readBase,
        readDeployed,
        readMembers,
      ),
    );
}

export function createPreviewLoader(db: Db, deployment: readonly Flow[] = []) {
  const read = previewTranslationReader();
  const readBase = publishedRuleBaseReader();
  const readDeployed = previewDeployedResourcesReader();
  const readMembers = previewDeployedMembersReader();
  const load = (claim: Pick<PreviewClaim, "set_id" | "revision">) =>
    loadPreview(
      db,
      claim,
      deployment,
      read,
      readBase,
      readDeployed,
      readMembers,
    );
  /** Fill the retained inputs a claim on the head Version reads, with the
   * same readers and isolation as a job. A cached entry is reused only after
   * the job's own identity checks, so warming changes no Preview result. */
  async function warm(tenant: string) {
    const loaded = await db
      .transaction()
      .setIsolationLevel("repeatable read")
      .execute(async (trx) => {
        const head = await trx
          .selectFrom("rule_base_version")
          .select("number")
          .orderBy("number", "desc")
          .limit(1)
          .executeTakeFirst();
        if (!head) return;
        const base = await readBase(trx, tenant, head.number);
        const pinned = await read(trx, tenant, head.number);
        const resources = await readDeployed(trx, tenant);
        const members = await readMembers(trx, tenant);
        return { base, pinned, resources, members };
      });
    // Materialization parses a retained base once per worker.
    if (loaded && isRetainedRuleBase(loaded.base))
      previewRuleBase(loaded.base, loaded.pinned?.internalAddressSpace);
    return loaded;
  }
  return Object.assign(load, { warm });
}
export async function loadPreviewSource(
  trx: Db,
  claim: Pick<PreviewClaim, "set_id" | "revision">,
  deployment: readonly Flow[] = [],
  readTranslation?: ReturnType<typeof previewTranslationReader>,
  readBase?: ReturnType<typeof publishedRuleBaseReader>,
  readDeployed?: ReturnType<typeof previewDeployedResourcesReader>,
  readMembers?: ReturnType<typeof previewDeployedMembersReader>,
) {
  const set = await trx
    .selectFrom("change_set")
    .select([
      "base_version",
      "tenant_id",
      sql<InventoryProposal | null>`inventory_adopt`.as("adopt"),
      sql<string | null>`retranslation_engine`.as("retranslationEngine"),
    ])
    .where("id", "=", claim.set_id)
    .where("revision", "=", claim.revision)
    .where("discarded", "=", false)
    .executeTakeFirst();
  if (!set) return;
  const base = await (readBase
    ? readBase(trx, set.tenant_id, set.base_version)
    : baseline(trx, set.base_version));
  const zones = await zoneOperations(trx, claim.set_id);
  const imports: ReviewedImport[] = [];
  if (zones.some((z) => z.pins.import)) {
    const snapshots = await sql<{
      nsg_id: string;
      snapshot: ReviewedImport["snapshot"];
    }>`select nsg_id,snapshot from zone_import_snapshot where set_id=${claim.set_id}`.execute(
      trx,
    );
    for (const op of zones) {
      const decision = op.pins.import;
      if (op.verb !== "onboard" || !decision) continue;
      const snapshot = snapshots.rows.find(
        (n) => n.nsg_id === decision.nsgId.toLowerCase(),
      )?.snapshot;
      if (!snapshot) throw new Error("Missing Import snapshot");
      imports.push({
        ...decision,
        zoneId: op.value.id,
        snapshot: decision.sourceReview?.current ?? snapshot,
      });
    }
  }
  const spaceEdits = await trx
    .selectFrom("internal_space_operation")
    .select(["revision", "prefixes"])
    .where("set_id", "=", claim.set_id)
    .where("revision", "<=", claim.revision)
    .orderBy("revision")
    .execute();
  const rules = await ruleOperations(trx, claim.set_id);
  for (const entry of imports) {
    if (entry.sourceReview?.action !== "pending") continue;
    const importedIds = new Set(entry.provenance.map((p) => p.ruleId));
    entry.sourceReview = {
      ...entry.sourceReview,
      edits: rules
        .filter((r) => importedIds.has(r.rule_id) && r.verb !== "create")
        .map((r) => ({ verb: r.verb, rule: r.value, author: r.author_id })),
    };
  }
  const objects = await objectOperations(trx, claim.set_id);
  const pendingMembers = await pendingManagedAsgMembers(trx, set.tenant_id, []);
  const writerScopes =
    pendingMembers.length ||
    base.addresses.some((o) => o.kind === "managedAsg") ||
    objects.some((o) => o.value?.kind === "managedAsg")
      ? await readManagedAsgWriterScopes(trx, set.tenant_id)
      : [];
  const pinned = await (readTranslation
    ? readTranslation(trx, set.tenant_id, set.base_version)
    : pinnedTranslation(trx, set.base_version));
  const policy = await readToolPaths(trx, set.tenant_id);
  const observed = await observedPreviewState(
    trx,
    set.tenant_id,
    readDeployed,
    readMembers,
  );
  // The Deployment seeds an ASG adopted in place before it plans, in ARM
  // Environments only: Terraform refuses adoption in place (#201).
  const adoptionCatalog = adoptsInPlace(
    [
      ...base.addresses,
      ...objects.flatMap((o) =>
        o.value?.kind === "managedAsg" ? [o.value] : [],
      ),
    ],
    observed.members,
    armEnvironments(observed),
  )
    ? await workloadCatalog(trx, set.tenant_id, base.zones)
    : null;
  return {
    toolPaths: reviewToolPaths(
      claim.set_id,
      claim.revision,
      policy,
      deployment,
    ),
    writerScopes,
    pendingMembers,
    retranslationEngine: set.retranslationEngine,
    baseVersion: set.base_version,
    adopt: set.adopt,
    imports,
    folders: await folderOperations(trx, claim.set_id, claim.revision),
    folderBase: await versionFolders(trx, set.base_version),
    base,
    zones,
    rules,
    objects,
    stored: pinned?.stored ?? null,
    spaceEdits,
    internalAddressSpace: pinned?.internalAddressSpace,
    adoptionCatalog,
    ...observed,
  };
}

/** The Environments that member steps run in through ARM writes. */
function armEnvironments(state: {
  memberEnvironments: readonly string[];
  terraformEnvironments: readonly string[];
}) {
  const terraform = new Set(state.terraformEnvironments);
  return new Set(state.memberEnvironments.filter((id) => !terraform.has(id)));
}

export async function observedPreviewState(
  trx: Db,
  tenantId: string,
  readDeployed = deployedResources,
  readMembers = deployedMembers,
) {
  const resources = await readDeployed(trx, tenantId);
  const members = await readMembers(trx, tenantId);
  // Member steps run in both Deployment modes (ADR 0010, ADR 0024).
  const steps = await sql<{
    id: string;
    terraform: boolean;
  }>`select id,deployment_mode='Terraform' terraform from environment
    where tenant_id=${tenantId} order by id`.execute(trx);
  const peering = await sql<{ vnets: NetworkObservation["vnets"] }>`
      select o.snapshot->'vnets' as vnets from network_observation o join environment e on e.id=o.environment_id
      where o.complete and e.tenant_id=${tenantId} order by e.id`.execute(trx);
  return {
    resources,
    members,
    subscriptions: await subscriptionOwners(trx, tenantId),
    memberEnvironments: steps.rows.map((r) => r.id),
    terraformEnvironments: steps.rows.flatMap((r) =>
      r.terraform ? [r.id] : [],
    ),
    observedVnets: peering.rows.flatMap((r) => r.vnets),
  };
}

export type PreviewSource = NonNullable<
  Awaited<ReturnType<typeof loadPreview>>
>;
/** Materialize the revision on the compute thread. The edit API and the
 * Preview replay the same stable-ID operations in their stored order. */
export function materializePreview(source: PreviewSource): DraftInput {
  const { base, rules, objects, stored, resources, observedVnets } = source;
  const published = previewRuleBase(base, source.internalAddressSpace);
  const zones = replayZones(published.zones, source.zones);
  // The pins on both sides name the Environment that writes them now, so a
  // re-home shows no change of membership.
  const deployedAsgs = source.members.flatMap((r) =>
    r.kind === "asg" ? [r.value] : [],
  );
  const pins = (addresses: typeof published.addresses) =>
    currentPins(addresses, zones, source.subscriptions, deployedAsgs);
  const { addresses } = pins(published.addresses);
  const baseline =
    addresses === published.addresses ? published : { ...published, addresses };
  const candidate = {
    ...baseline,
    zones,
    internalAddressSpace:
      source.spaceEdits.at(-1)?.prefixes ?? baseline.internalAddressSpace,
    addresses: [
      ...applyMemberFacts(baseline, source.adopt?.facts ?? []).addresses,
    ],
    services: [...baseline.services],
    serviceGroups: [...baseline.serviceGroups],
    rules: replayRules(baseline.rules, rules),
  };
  const edits: PreviewEdit[] = rules.map((r) => ({
    revision: r.revision,
    kind: "rule",
    verb: r.verb,
    id: r.value.id,
    name: r.value.name,
    ...(r.folder_layout && { layoutOnly: true }),
  }));
  if (source.adopt)
    edits.push({
      revision: 1,
      kind: "inventory",
      id: "inventory",
      name: "Adopt Azure inventory",
      verb: "edit",
    });
  const adoptedInventory = source.adopt
    ? applyFacts(
        stored?.inventory ?? {
          applicationGatewayV2SubnetIds: [],
          outsideZonePrefixes: [],
        },
        baseline.zones,
        source.adopt.facts,
      )
    : undefined;
  for (const folder of source.folders)
    edits.push({
      revision: folder.revision,
      kind: "folder",
      verb: folder.verb,
      id: folder.folder_id,
      name: folder.name || "—",
    });
  for (const { revision } of source.spaceEdits)
    edits.push({
      revision,
      kind: "internalAddressSpace",
      verb: "edit",
      id: "internalAddressSpace",
      name: "Internal address space",
    });
  for (const o of objects) {
    const name =
      o.value?.name ??
      candidate[o.kind].find((v) => v.id === o.object_id)?.name ??
      o.object_id;
    edits.push({
      revision: o.revision,
      kind: o.kind,
      verb: o.verb,
      id: o.object_id,
      name,
    });
    applyObject(candidate, o.kind, o.object_id, o.value);
  }
  const current = pins(candidate.addresses);
  candidate.addresses = current.addresses;
  const releases = source.zones.filter(
    (z) => z.verb === "remove" && z.pins.resolution,
  );
  const forgotten = new Set(
    releases.flatMap((z) => [
      z.value.subnetId.toLowerCase(),
      ...(z.pins.resolution?.action === "forget"
        ? [z.value.managedNsgId.toLowerCase()]
        : []),
    ]),
  );
  const retainedResources = resources.filter(
    (r) => !forgotten.has(r.resource_id.toLowerCase()),
  );
  const deployed = {
    nsgs: retainedResources.flatMap((r) => (r.kind === "nsg" ? [r.value] : [])),
    subnets: retainedResources.flatMap((r) =>
      r.kind === "subnet" ? [r.value] : [],
    ),
  };
  for (const op of source.zones) {
    edits.push({
      revision: op.revision,
      kind: "zone",
      verb:
        op.verb === "remove"
          ? "delete"
          : op.verb === "edit"
            ? "edit"
            : "create",
      id: op.value.id,
      name: op.value.name,
      pins: {
        ...(op.pins.subnet && { subnet: op.pins.subnet }),
        ...(op.pins.vnet && { vnet: op.pins.vnet }),
        ...(op.pins.applicationGatewayV2 && { applicationGatewayV2: true }),
      },
    });
    if (
      op.verb === "onboard" &&
      !deployed.subnets.some(
        (s) => s.subnetId.toLowerCase() === op.value.subnetId.toLowerCase(),
      )
    )
      deployed.subnets.push({
        zoneId: op.value.id,
        subnetId: op.value.subnetId,
        vnetId: op.value.vnetId,
        prefixes: op.value.prefixes,
        nsgId: op.pins.import?.nsgId ?? null,
      });
  }
  for (const entry of source.imports) {
    if (
      deployed.nsgs.some(
        (n) => n.managedNsgId.toLowerCase() === entry.nsgId.toLowerCase(),
      )
    )
      continue;
    deployed.nsgs.push(snapshotPolicy(entry.snapshot));
  }
  const candidateInventory =
    adoptedInventory ||
    source.zones.some((op) => op.verb === "onboard") ||
    objects.some((op) => op.asg_pin)
      ? externalAsgPins(
          pinnedInventory(
            adoptedInventory ?? stored?.inventory,
            baseline.zones,
            source.zones.filter((z) => z.verb === "onboard").map((z) => z.pins),
          ),
          candidate.addresses,
          objects,
        )
      : undefined;
  const parsed =
    !source.zones.length && !objects.length && !source.spaceEdits.length
      ? {
          ...candidate,
          rules: rulesAgainstCatalog(baseline).parse(candidate.rules),
        }
      : ruleBaseSchema.parse(candidate);
  const members = source.adoptionCatalog
    ? withAdoptedSeeds(
        source.members,
        adoptedAsgSeeds(
          parsed.addresses,
          candidateInventory ?? stored?.inventory ?? {},
          source.adoptionCatalog,
          source.members,
          armEnvironments(source),
        ),
      )
    : source.members;
  return {
    ...(source.imports.length && { imports: source.imports }),
    writerScopes: source.writerScopes,
    pendingMembers: source.pendingMembers,
    memberSteps: {
      environments: source.memberEnvironments,
      deployed: confirmedMembership(members),
      ...(current.released.size && { released: [...current.released] }),
    },
    terraformEnvironments: source.terraformEnvironments,
    engineReview: source.retranslationEngine ? "proposal" : "ordinary",
    toolPaths: source.toolPaths,
    baseline,
    ...(releases.length && { releaseZoneIds: releases.map((z) => z.value.id) }),
    ...(adoptedInventory && { inventoryAdopt: true }),
    ...(candidateInventory && { candidateInventory }),
    candidate: parsed,
    stored,
    deployed,
    observedVnets,
    edits: edits.sort((a, b) => a.revision - b.revision),
  };
}
