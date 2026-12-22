import { isDeepStrictEqual } from "node:util";
import {
  compareImport,
  snapshotPolicy,
  type ReviewedImport,
} from "./import/snapshot.js";
import { evaluateToolPaths } from "./expiry-paths.js";
import type { Flow } from "./evaluate.js";
import type { RuleBase } from "@nsgfw/model";
import {
  createTranslationSnapshot,
  engineVersion,
  translateIncremental,
  type TranslationSnapshot,
} from "./incremental.js";
import {
  managedAsgBoundaryMembers,
  managedAsgWriteDependencies,
  type ManagedAsgBoundaryMember,
} from "./managed-asg-dependencies.js";
import { managedAsgs, membershipLimitFindings } from "./managed-asg.js";
import { addressUnion, coveredBy } from "./prefixes.js";
import { previewResources, ruleDiff } from "./preview.js";
import { storedPreview } from "./preview-lists.js";
import { targetInventory } from "./translation-result.js";
import { policyDeltas } from "./flow-space.js";
import { frame } from "./frame.js";
import { measureNsg, TranslationValidationError } from "./limits.js";
import {
  planWrites,
  pinnedAsgMembers,
  versionWriteState,
  WriteOrderError,
  type ComparePolicyRules,
  type WriteState,
} from "./write-plan.js";
import { MemberStepError } from "./member-steps.js";
import {
  memberStepFailure,
  memberStepStates,
  type MemberState,
} from "./member-state.js";
import type {
  FrameRule,
  InventoryVnet,
  InventorySubnet,
  NsgRule,
  PartitionKey,
  PlacementInventory,
} from "./types.js";

/** ADR 0008 exempts only a proven closure. Evaluate both families over the full
 * address space, including service tags, Azure defaults and first-match priorities. */
export function closingAdoptEnvironments(
  result: ReturnType<typeof translateDraft>,
) {
  const environments = new Set<string>();
  let closed = false;
  for (const change of result.preview.nsgs) {
    const id = change.managedNsgId.toLowerCase();
    const before = result.previous.nsgs.find(
      (n) => n.managedNsgId.toLowerCase() === id,
    );
    const after = result.snapshot.nsgs.find(
      (n) => n.managedNsgId.toLowerCase() === id,
    );
    const zone = result.snapshot.base.zones.find(
      (z) => z.managedNsgId.toLowerCase() === id,
    );
    if (!before || !after || !zone) return;
    for (const direction of ["inbound", "outbound"] as const) {
      // Unknown external membership cannot prove that traffic only closes.
      if (
        [...before[direction], ...after[direction]].some(
          (r) =>
            ("sourcePartition" in r && r.sourcePartition[0] === "asg") ||
            ("destinationPartition" in r &&
              r.destinationPartition[0] === "asg"),
        )
      )
        return;
      const deltas = policyDeltas(
        before,
        after,
        direction,
        ["0.0.0.0/0", "::/0"],
        { local: [], includeLoadBalancer: true },
        [],
      );
      if (deltas.some((d) => d.access === "allow")) return;
      if (deltas.length) closed = true;
    }
    environments.add(zone.environmentId);
  }
  return closed ? [...environments].sort() : undefined;
}

const partitionFamily = (partition: PartitionKey | undefined) =>
  partition?.[0] === "prefix"
    ? partition[1]
    : partition?.[0] === "fallback"
      ? partition[2]
      : undefined;
const ipv6Row = (row: NsgRule) =>
  "sourcePartition" in row &&
  (partitionFamily(row.sourcePartition) === 6 ||
    partitionFamily(row.destinationPartition) === 6);
// Stored rows come back from JSONB without undefined fields.
const ipv4Rows = (rows: readonly NsgRule[]): unknown =>
  JSON.parse(JSON.stringify(rows.filter((r) => !ipv6Row(r))));
const asgRows = (rows: readonly NsgRule[]) =>
  rows.flatMap((row) =>
    "sourcePartition" in row
      ? [
          ...(row.sourcePartition[0] === "asg" ? row.source : []),
          ...(row.destinationPartition[0] === "asg" ? row.destination : []),
        ]
      : [],
  );

/** ADR 0006: an Adopt that changes how NSGs carry ASG members, not which flows
 * they let through. Every ASG reference stands for the IPv4 members the
 * candidate records, and no flow may open except IPv6 flows to or from the
 * IPv6 addresses of a joined member, on rows next to an unchanged reference
 * to its ASG that already lets its IPv4 address in. An External ASG whose
 * reference may match IPv6 addresses, or whose Azure membership differs from
 * the candidate's, is not known exactly. An NSG that references one must keep
 * all rows outside IPv6, so the NSG of a Zone that got its first or lost its
 * last private endpoint cannot trade it for member IPs. A Managed ASG with
 * open membership Drift is not known at all, and no NSG that references it
 * may change. */
export function referenceAdoptable(
  result: ReturnType<typeof translateDraft>,
  {
    switchedZoneIds,
    joins = [],
    unsettledAsgIds = [],
  }: {
    switchedZoneIds: readonly string[];
    joins?: readonly { asgId: string; ipv6: readonly string[] }[];
    unsettledAsgIds?: readonly string[];
  },
) {
  const switched = new Set(switchedZoneIds);
  const unsettled = new Set(unsettledAsgIds.map((id) => id.toLowerCase()));
  const asgs = pinnedAsgMembers(
    result.snapshot.inventory,
    result.snapshot.base.addresses,
  );
  const ipv4Only = new Set(
    (result.snapshot.inventory.externalAsgs ?? [])
      .filter(
        (asg) =>
          "members" in asg &&
          !unsettled.has(asg.id.toLowerCase()) &&
          asg.ipv6OnlyMemberIds.length === 0 &&
          asg.members.every(
            (member) =>
              member.addresses.length > 0 &&
              member.addresses.every(({ address }) => !address.includes(":")),
          ),
      )
      .map((asg) => asg.id.toLowerCase()),
  );
  const managed = new Set(managedAsgs(result.snapshot.base.addresses).keys());
  for (const group of managed) if (!unsettled.has(group)) ipv4Only.add(group);
  for (const change of result.preview.nsgs) {
    const id = change.managedNsgId.toLowerCase();
    const before = result.previous.nsgs.find(
      (n) => n.managedNsgId.toLowerCase() === id,
    );
    const after = result.snapshot.nsgs.find(
      (n) => n.managedNsgId.toLowerCase() === id,
    );
    const zone = result.snapshot.base.zones.find(
      (z) => z.managedNsgId.toLowerCase() === id,
    );
    if (!before || !after || !zone) return false;
    for (const direction of ["inbound", "outbound"] as const) {
      const referenced = new Set(
        asgRows([...before[direction], ...after[direction]]).map((asg) =>
          asg.toLowerCase(),
        ),
      );
      if (
        [...referenced].some(
          (asg) => !asgs.has(asg) || (managed.has(asg) && unsettled.has(asg)),
        )
      )
        return false;
      if (
        [...referenced].some((asg) => !ipv4Only.has(asg)) &&
        (switched.has(zone.id) ||
          !isDeepStrictEqual(
            ipv4Rows(before[direction]),
            ipv4Rows(after[direction]),
          ))
      )
        return false;
      const allowed = addressUnion(
        joins.flatMap((j) =>
          referenced.has(j.asgId.toLowerCase()) ? j.ipv6 : [],
        ),
      ).filter((r) => r.family === "ipv6");
      const within = (spans: readonly { first: bigint; last: bigint }[]) =>
        spans.every((s) =>
          coveredBy({ family: "ipv6", first: s.first, last: s.last }, allowed),
        );
      const deltas = policyDeltas(
        before,
        after,
        direction,
        ["0.0.0.0/0", "::/0"],
        { local: [], includeLoadBalancer: true, asgs },
        [],
      );
      if (
        deltas.some(
          ({ access, box }) =>
            access === "allow" &&
            !(
              box.family === "ipv6" &&
              (within(box.source) || within(box.destination))
            ),
        )
      )
        return false;
    }
  }
  return true;
}

export interface PreviewEdit {
  revision: number;
  kind:
    | "internalAddressSpace"
    | "rule"
    | "addresses"
    | "services"
    | "serviceGroups"
    | "zone"
    | "inventory"
    | "folder";
  verb: "create" | "edit" | "move" | "delete";
  id: string;
  name: string;
  layoutOnly?: true;
  pins?: {
    subnet?: InventorySubnet;
    vnet?: InventoryVnet;
    applicationGatewayV2?: boolean;
  };
}
export interface DraftInput {
  writerScopes?: readonly string[];
  pendingMembers?: readonly ManagedAsgBoundaryMember[];
  /** Confirmed membership and the Environments that run member steps. */
  memberSteps?: {
    environments: readonly string[];
    deployed: MemberState;
    /** Managed ASGs whose subscription left their Environment. */
    released?: readonly string[];
  };
  /** Environments whose repository pipeline writes them (ADR 0010). */
  terraformEnvironments?: readonly string[];
  releaseZoneIds?: readonly string[];
  inventoryAdopt?: boolean;
  engineReview?: "ordinary" | "proposal" | "carry";
  /** Trusted automatic Adopt classification from its ordinary inventory diff. */
  carryEnvironmentIds?: readonly string[];
  imports?: ReviewedImport[];
  toolPaths: { reviewKey: string; paths: readonly Flow[] };
  baseline: RuleBase;
  candidate: RuleBase;
  candidateInventory?: PlacementInventory;
  stored: Pick<
    TranslationSnapshot,
    "engineVersion" | "inventory" | "nsgs" | "usage" | "placements"
  > | null;
  deployed: WriteState;
  observedVnets: readonly InventoryVnet[];
  edits: PreviewEdit[];
}

type DraftTranslationInput = Pick<
  DraftInput,
  | "baseline"
  | "candidate"
  | "stored"
  | "candidateInventory"
  | "edits"
  | "carryEnvironmentIds"
  | "engineReview"
  | "inventoryAdopt"
  | "releaseZoneIds"
>;

export function retainedTranslation(
  snapshot: TranslationSnapshot,
  previous: TranslationSnapshot,
  held: Set<string>,
): TranslationSnapshot {
  if (!held.size) return snapshot;
  const storedNsgs = new Map(
    previous.nsgs
      .filter((n) => held.has(n.zoneId))
      .map((n) => [n.managedNsgId.toLowerCase(), n]),
  );
  const usage = new Map(
    previous.usage.map((u) => [u.managedNsgId.toLowerCase(), u]),
  );
  const placements = new Map(previous.placements?.map((p) => [p.zoneId, p]));
  return {
    ...snapshot,
    nsgs: snapshot.nsgs.map(
      (n) => storedNsgs.get(n.managedNsgId.toLowerCase()) ?? n,
    ),
    usage: snapshot.usage.map((u) =>
      storedNsgs.has(u.managedNsgId.toLowerCase())
        ? (usage.get(u.managedNsgId.toLowerCase()) ?? u)
        : u,
    ),
    ...(snapshot.placements && {
      placements: snapshot.placements.flatMap((p) =>
        held.has(p.zoneId) ? (placements.get(p.zoneId) ?? []) : p,
      ),
    }),
  };
}

export function translateDraft(input: DraftTranslationInput): ReturnType<
  typeof translateCandidate
> & {
  waitingForRetranslation?: true;
  carriedZoneIds?: string[];
} {
  const stored = input.stored;
  if (
    !stored ||
    stored.engineVersion === engineVersion ||
    !input.engineReview ||
    input.engineReview === "proposal"
  )
    return translateCandidate(input);
  const upgrade = translateCandidate({
    baseline: input.baseline,
    candidate: input.baseline,
    stored,
    edits: [],
  });
  const own = translateCandidate({ ...input, stored: upgrade.snapshot });
  const affected = new Set(own.preview.affectedZoneIds);
  const environments = new Set(
    input.carryEnvironmentIds ??
      [...input.baseline.zones, ...input.candidate.zones]
        .filter((z) => affected.has(z.id))
        .map((z) => z.environmentId),
  );
  const pending = new Set(upgrade.preview.affectedZoneIds);
  const overlap = input.baseline.zones.filter(
    (z) => pending.has(z.id) && environments.has(z.environmentId),
  );
  const carried =
    input.engineReview === "carry" ? overlap.map((z) => z.id) : [];
  const held = new Set(
    [...pending].filter(
      (id) =>
        !(input.engineReview === "carry"
          ? carried.includes(id)
          : affected.has(id)),
    ),
  );
  const snapshot = retainedTranslation(own.snapshot, upgrade.previous, held);
  if (carried.length)
    return {
      ...own,
      snapshot,
      previous: upgrade.previous,
      preview: {
        ...own.preview,
        ...previewResources(upgrade.previous, snapshot),
        affectedZoneIds: [...new Set([...affected, ...carried])].sort(),
        usage: snapshot.usage,
      },
      carriedZoneIds: carried,
    };
  return {
    ...own,
    snapshot,
    ...(overlap.length && { waitingForRetranslation: true as const }),
  };
}

function translateCandidate(input: DraftTranslationInput) {
  const { baseline, candidate, edits } = input;
  // Installations predating persisted translations contain the genesis Version.
  const previous = input.stored
    ? { base: baseline, ...input.stored }
    : createTranslationSnapshot(baseline, {
        applicationGatewayV2SubnetIds: [],
        outsideZonePrefixes: [],
      });
  const moved = edits.filter((e) => e.kind === "rule" && e.verb === "move");
  const translated = translateIncremental(
    previous,
    candidate,
    input.candidateInventory ?? previous.inventory,
    moved.flatMap((edit) => (edit.layoutOnly ? [] : [edit.id])),
    moved.flatMap((edit) => (edit.layoutOnly ? [edit.id] : [])),
  );
  if (input.inventoryAdopt) {
    const changed = new Set(
      translated.preview.nsgs.map((n) => n.managedNsgId.toLowerCase()),
    );
    translated.preview.affectedZoneIds = [
      ...new Set([
        ...translated.preview.affectedZoneIds,
        ...candidate.zones
          .filter((z) => changed.has(z.managedNsgId.toLowerCase()))
          .map((z) => z.id),
      ]),
    ].sort();
  }
  const active = new Set(
    candidate.zones.map((z) => z.managedNsgId.toLowerCase()),
  );
  const retired = previous.nsgs.filter(
    (n) => n.retiredSubnet && !active.has(n.managedNsgId.toLowerCase()),
  );
  const localFacts = targetInventory(translated.snapshot.inventory);
  const subnets = new Map(
    translated.snapshot.inventory.subnets?.map((s) => [s.id.toLowerCase(), s]),
  );
  for (const zone of baseline.zones) {
    if (
      active.has(zone.managedNsgId.toLowerCase()) ||
      input.releaseZoneIds?.includes(zone.id)
    )
      continue;
    const pinned = subnets.get(zone.subnetId.toLowerCase());
    const retiredSubnet = {
      id: zone.subnetId,
      vnetId: pinned?.vnetId ?? zone.vnetId,
      prefixes: pinned?.prefixes ?? zone.prefixes,
    };
    const { inbound, outbound } = frame(
      { ...zone, prefixes: [...retiredSubnet.prefixes] },
      [],
      localFacts(zone).gateway,
      [],
    );
    const retained = (rule: FrameRule) =>
      rule.origin.element === "platformException" ||
      rule.origin.element === "denyAll";
    retired.push({
      zoneId: zone.id,
      managedNsgId: zone.managedNsgId,
      retiredSubnet,
      inbound: inbound.filter(retained),
      outbound: outbound.filter(retained),
    });
  }
  if (!retired.length && !previous.nsgs.some((n) => n.retiredSubnet))
    return { ...translated, previous };
  const usage = [...translated.snapshot.usage];
  for (const nsg of retired) {
    if (!nsg.retiredSubnet) throw new Error("Missing Retired NSG subnet");
    const facts = localFacts({
      subnetId: nsg.retiredSubnet.id,
      managedNsgId: nsg.managedNsgId,
    });
    const measured = measureNsg(
      nsg.managedNsgId,
      [...nsg.inbound, ...nsg.outbound],
      facts.hasPrivateEndpoint,
      facts.projected,
    );
    if (measured.findings.some((f) => f.severity === "error"))
      throw new TranslationValidationError(measured.findings);
    usage.push(measured.usage);
  }
  const snapshot = {
    ...translated.snapshot,
    nsgs: [...translated.snapshot.nsgs, ...retired],
    usage,
  };
  return {
    ...translated,
    previous,
    snapshot,
    preview: {
      ...translated.preview,
      ...previewResources(previous, snapshot),
      usage: snapshot.usage,
    },
  };
}

export function isLayoutOnlyDraft(
  edits: PreviewEdit[],
  preview: ReturnType<typeof translateDraft>["preview"],
) {
  return (
    edits.length > 0 &&
    edits.every((edit) => edit.kind === "folder" || edit.layoutOnly) &&
    !preview.affectedZoneIds.length &&
    !preview.nsgs.length &&
    !preview.associations.length
  );
}

export function computeDraftPreview(
  input: DraftInput,
  translated?: ReturnType<typeof translateDraft>,
  comparePolicyRules?: ComparePolicyRules,
) {
  const artifact = draftPreview(input, translated, comparePolicyRules);
  return "preview" in artifact
    ? { ...artifact, preview: storedPreview(artifact.preview) }
    : artifact;
}

function draftPreview(
  input: DraftInput,
  translated?: ReturnType<typeof translateDraft>,
  comparePolicyRules?: ComparePolicyRules,
) {
  const { edits, deployed, observedVnets } = input;
  const details = input.imports?.map((entry) => ({
    ...entry,
    changes: null as ReturnType<typeof compareImport> | null,
  }));
  const imported = details ? { imports: details } : {};
  try {
    const translation = translated ?? translateDraft(input);
    const { snapshot, previous } = translation;
    const preview = { ...translation.preview };
    if (isLayoutOnlyDraft(edits, preview)) {
      const empty = { nsgs: [], subnets: [] };
      const results: ReturnType<typeof evaluateToolPaths>["results"] = [];
      return {
        ...imported,
        status: "ready",
        edits,
        preview,
        layoutOnly: true as const,
        plan: planWrites(empty, empty),
        toolPaths: {
          reviewKey: input.toolPaths.reviewKey,
          results,
          hold: null,
        },
      } as const;
    }
    membershipLimitFindings(snapshot.base);
    const changedGroups = (preview.managedAsgs ?? []).flatMap((change) => [
      ...("before" in change ? [change.before] : []),
      ...("after" in change ? [change.after] : []),
    ]);
    const missingWriters = new Set<string>();
    const writers = new Set(input.writerScopes);
    const checkWriter = (owner: string, group: string, nic: string) => {
      for (const id of [group, nic]) {
        const subscription = id.split("/").slice(0, 3).join("/").toLowerCase();
        if (!writers.has(owner + "|" + subscription)) missingWriters.add(group);
      }
    };
    for (const group of changedGroups)
      for (const member of group.members)
        checkWriter(group.environmentId, group.id, member.id);
    const target = versionWriteState(snapshot);
    const members = managedAsgBoundaryMembers(
      input.pendingMembers ?? [],
      snapshot.base.addresses,
    );
    const asgs = pinnedAsgMembers(snapshot.inventory, snapshot.base.addresses);
    // Validate the member steps a Deployment will run (ADR 0024).
    const steps =
      input.memberSteps &&
      memberStepStates(
        input.memberSteps.deployed,
        snapshot.base.addresses,
        snapshot.inventory,
        new Set(input.memberSteps.environments),
        asgs,
        new Set(input.memberSteps.released),
      );
    for (const m of members) if (!asgs.has(m.asg)) asgs.set(m.asg, []);
    if (
      members.length &&
      (preview.nsgs.length || preview.associations.length)
    ) {
      const dependencies = managedAsgWriteDependencies(
        deployed,
        target,
        members,
        asgs,
        snapshot.inventory.vnets,
        (m) => m.asg,
      );
      const resources = [
        ...preview.nsgs.map((n) => n.managedNsgId),
        ...preview.associations.map(
          (c) => ("after" in c ? c.after : c.before).subnetId,
        ),
      ];
      const groups = new Set(
        resources.flatMap((id) => [
          ...(dependencies.get(id.toLowerCase()) ?? []),
        ]),
      );
      for (const member of members)
        if (groups.has(member.asg))
          checkWriter(member.owner, member.asg, member.nic);
    }
    // The repository pipeline only creates Managed ASGs (ADR 0010). A Draft
    // that drops an adoption leaves the ASG alone.
    const terraform = new Set(input.terraformEnvironments);
    const deployedAsgs = new Set(
      input.memberSteps?.deployed.asgs.map((a) => a.id.toLowerCase()),
    );
    const adoptions = (preview.managedAsgs ?? []).flatMap((change) =>
      "after" in change &&
      terraform.has(change.after.environmentId) &&
      !deployedAsgs.has(change.after.id.toLowerCase()) &&
      change.after.members.some((m) => m.adoptedInPlace)
        ? [change.after.id]
        : [],
    );
    if (adoptions.length)
      return {
        ...imported,
        status: "blocked",
        reason: "asgAdoptTerraform",
        resources: [...new Set(adoptions)].sort(),
        edits,
        preview,
      } as const;
    if (missingWriters.size)
      return {
        ...imported,
        status: "blocked",
        reason: "managedAsgWriterRequired",
        resources: [...missingWriters]
          .filter(
            (id) =>
              changedGroups.some((group) => group.id === id) ||
              members.some((member) => member.desired && member.asg === id),
          )
          .sort(),
        edits,
        preview,
      } as const;
    for (const entry of details ?? []) {
      const nsg = snapshot.nsgs.find((n) => n.zoneId === entry.zoneId);
      const original = deployed.nsgs.find(
        (n) => n.managedNsgId.toLowerCase() === entry.nsgId.toLowerCase(),
      );
      const subnet = target.subnets.find((s) => s.zoneId === entry.zoneId);
      const observed =
        subnet &&
        deployed.subnets.find(
          (s) => s.subnetId.toLowerCase() === subnet.subnetId.toLowerCase(),
        );
      const expected = snapshotPolicy(entry.snapshot);
      if (
        !nsg ||
        !subnet ||
        observed?.nsgId?.toLowerCase() !== entry.nsgId.toLowerCase() ||
        !original ||
        !isDeepStrictEqual(original.inbound, expected.inbound) ||
        !isDeepStrictEqual(original.outbound, expected.outbound)
      ) {
        return {
          ...imported,
          status: "blocked",
          reason: "importBaselineChanged",
          edits,
          preview,
        } as const;
      }
      entry.changes = compareImport(
        entry,
        nsg,
        snapshot.base,
        snapshot.inventory,
      );
      preview.associations = preview.associations.filter(
        (change) =>
          ("after" in change
            ? change.after
            : change.before
          ).subnetId.toLowerCase() !== subnet.subnetId.toLowerCase(),
      );
      if (entry.disposition === "swap") {
        preview.associations.push({
          kind: "changed",
          before: { subnetId: subnet.subnetId, managedNsgId: entry.nsgId },
          after: { subnetId: subnet.subnetId, managedNsgId: nsg.managedNsgId },
        });
      } else {
        preview.nsgs = preview.nsgs.map((change) =>
          change.managedNsgId.toLowerCase() === entry.nsgId.toLowerCase()
            ? { ...change, kind: "changed", rules: ruleDiff(original, nsg) }
            : change,
        );
      }
    }
    if (details?.some((entry) => entry.sourceReview?.action === "pending"))
      return {
        ...imported,
        status: "blocked",
        reason: "importSourceChanged",
        edits,
        preview,
      } as const;
    if (
      details?.some((entry) =>
        entry.notes.some(
          (note, index) =>
            note.severity === "blocking" &&
            !entry.acknowledgments.some((a) => a.index === index),
        ),
      )
    ) {
      return {
        status: "blocked",
        reason: "importNotes",
        ...imported,
        edits,
        preview,
      } as const;
    }
    const subnets = new Map(
      deployed.subnets.map((s) => [s.subnetId.toLowerCase(), s]),
    );
    const activeBefore = new Set(input.baseline.zones.map((z) => z.id));
    const handovers = input.candidate.zones
      .filter((z) => {
        if (activeBefore.has(z.id)) return false;
        const associated = subnets.get(z.subnetId.toLowerCase())?.nsgId;
        return (
          associated &&
          !details?.some(
            (i) =>
              i.zoneId === z.id &&
              i.disposition === "swap" &&
              i.nsgId.toLowerCase() === associated.toLowerCase(),
          ) &&
          associated.toLowerCase() !== z.managedNsgId.toLowerCase()
        );
      })
      .map((z) => z.subnetId);
    if (handovers.length)
      return {
        ...imported,
        status: "blocked",
        reason: "handoverRequired",
        resources: handovers.sort(),
        edits,
        preview,
      } as const;
    const policies = new Set(
      deployed.nsgs.map((n) => n.managedNsgId.toLowerCase()),
    );
    const missing = new Set<string>();
    for (const targetSubnet of target.subnets) {
      const current = subnets.get(targetSubnet.subnetId.toLowerCase());
      if (!current) missing.add(targetSubnet.subnetId);
      else if (current.nsgId && !policies.has(current.nsgId.toLowerCase()))
        missing.add(current.nsgId);
    }
    if (missing.size)
      return {
        ...imported,
        status: "blocked",
        reason: "missingDeployedState",
        resources: [...missing].sort(),
        edits,
        preview,
      } as const;
    try {
      const plan = planWrites(
        steps ? { ...deployed, ...steps.deployed } : deployed,
        steps ? { ...target, ...steps.target } : target,
        {
          pinnedVnets: snapshot.inventory.vnets ?? [],
          asgMembers: asgs,
          observedVnets,
        },
        comparePolicyRules,
      );
      const toolPaths = {
        reviewKey: input.toolPaths.reviewKey,
        ...evaluateToolPaths(
          input.stored || !input.baseline.zones.length ? previous : null,
          snapshot,
          input.toolPaths.paths,
        ),
      };
      return {
        ...imported,
        status: "ready",
        edits,
        preview,
        plan: pipelineWrites(plan, terraform, snapshot.inventory),
        ...(translation.waitingForRetranslation && {
          waitingForRetranslation: true as const,
        }),
        toolPaths,
      } as const;
    } catch (e) {
      if (e instanceof WriteOrderError)
        return {
          ...imported,
          status: "blocked",
          reason: e.code,
          cycle: e.cycle,
          edits,
          preview,
        } as const;
      if (e instanceof MemberStepError)
        return {
          ...imported,
          status: "blocked",
          reason: "memberSteps",
          ...memberStepFailure(e, [
            ...(steps?.deployed.members ?? []),
            ...(steps?.target.members ?? []),
          ]),
          edits,
          preview,
        } as const;
      throw e;
    }
  } catch (e) {
    if (e instanceof TranslationValidationError)
      return {
        ...imported,
        status: "blocked",
        reason: "validation",
        findings: e.findings,
        edits,
      } as const;
    throw e;
  }
}
/** Marks the membership writes of Terraform Environments. Their pipeline
 * writes them with permissions the tool cannot read (ADR 0010). The azurerm
 * association copies the ASGs that a network interface holds on an IPv6 IP
 * configuration alone onto its IPv4 ones, so the pre-check refuses such a
 * write (ADR 0006); the inventory shows this for External ASGs. */
function pipelineWrites(
  plan: ReturnType<typeof planWrites>,
  terraform: ReadonlySet<string>,
  inventory: Pick<PlacementInventory, "externalAsgs">,
) {
  if (!terraform.size) return plan;
  const ipv6 = new Map<string, string[]>();
  for (const asg of inventory.externalAsgs ?? [])
    if ("ipv6OnlyMemberIds" in asg)
      for (const nic of asg.ipv6OnlyMemberIds)
        ipv6.set(nic.toLowerCase(), [
          ...(ipv6.get(nic.toLowerCase()) ?? []),
          asg.id.toLowerCase(),
        ]);
  return {
    ...plan,
    writes: plan.writes.map((write) => {
      const owner =
        write.member?.value.environmentId ?? write.asg?.environmentId;
      if (!owner || !terraform.has(owner)) return write;
      const copied =
        write.member && ipv6.get(write.member.value.nicId.toLowerCase());
      return {
        ...write,
        pipeline: true as const,
        ...(copied && { ipv6Copied: [...new Set(copied)].sort() }),
      };
    }),
  };
}
type ReadyPreview = Extract<
  ReturnType<typeof computeDraftPreview>,
  { status: "ready" }
>;
export type DraftPreview =
  | ReturnType<typeof computeDraftPreview>
  // Retained artifacts written before migration 017 have no Tool path evidence.
  | (Omit<ReadyPreview, "toolPaths"> & { toolPaths?: undefined })
  | { status: "blocked"; reason: "invalidInputs"; edits: PreviewEdit[] };
export function previewSummary(artifact: DraftPreview) {
  return {
    status: artifact.status,
    edits: artifact.edits.length,
    ...("waitingForRetranslation" in artifact && {
      waitingForRetranslation: true as const,
    }),
    ...("layoutOnly" in artifact && { layoutOnly: true }),
    nsgs: "preview" in artifact ? artifact.preview.nsgs.length : null,
    ...(artifact.status === "ready" &&
      artifact.toolPaths && {
        toolPaths: {
          ...artifact.toolPaths,
          results: artifact.toolPaths.results.filter(
            (r) => r.status !== "safe",
          ),
        },
      }),
    writes: artifact.status === "ready" ? artifact.plan.writes.length : null,
    steps: artifact.status === "ready" ? artifact.plan.steps.length : null,
    reason: artifact.status === "blocked" ? artifact.reason : null,
    limits:
      artifact.status === "blocked" && artifact.reason === "validation"
        ? artifact.findings.filter((f) => f.severity === "error")
        : [],
  };
}
export type PreviewSummary = ReturnType<typeof previewSummary>;
