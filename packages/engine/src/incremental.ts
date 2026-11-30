import type { RuleBase } from "@nsgfw/model";
import { required, resolveCoverage } from "./coverage.js";
import { dependencies, versionContext } from "./dependencies.js";
import { translateTargets, translateWithDiagnostics } from "./pipeline.js";
import { previewResources } from "./preview.js";
import { rangeReader } from "./prefixes.js";
import type { ManagedNsg, PlacementInventory, PreviousNsg } from "./types.js";

/** Persist this identifier with the generated Rules. Change it when translation semantics change. */
export const engineVersion = "1.2.1";

export interface TranslationSnapshot {
  /** Absent on legacy snapshots whose generating engine is unknown. */
  readonly engineVersion?: string | null;
  readonly base: RuleBase;
  readonly inventory: PlacementInventory;
  readonly nsgs: readonly ManagedNsg[];
  readonly usage: Readonly<
    ReturnType<typeof translateWithDiagnostics>["usage"]
  >;
  /** Rule IDs before egress elision. Older stored Versions may omit this index. */
  readonly placements?: readonly {
    zoneId: string;
    ruleIds: readonly string[];
  }[];
}

function placementIndex(ids: Iterable<string>) {
  return new Map(Array.from(ids, (id) => [id, new Set<string>()]));
}

function entries(index: Map<string, Set<string>>) {
  return Array.from(index, ([zoneId, ids]) => ({ zoneId, ruleIds: [...ids] }));
}

export function createTranslationSnapshot(
  base: RuleBase,
  inventory: PlacementInventory,
  previous: readonly PreviousNsg[] = [],
): TranslationSnapshot {
  const targets = new Set(base.zones.map((z) => z.id));
  const index = placementIndex(targets);
  const { nsgs, usage } = translateTargets(
    base,
    inventory,
    previous,
    resolveCoverage(base, inventory),
    targets,
    new Map(),
    index,
  );
  return {
    engineVersion,
    base,
    inventory,
    nsgs,
    usage,
    placements: entries(index),
  };
}

/** Inputs and snapshots are immutable Version values. The same base NSGs supply priorities to every changed target. */
export function translateIncremental(
  previous: TranslationSnapshot,
  base: RuleBase,
  inventory: PlacementInventory,
  movedRuleIds: readonly string[] = [],
  layoutMoveIds: readonly string[] = [],
  publishedCoverage?: () => ReturnType<typeof resolveCoverage>,
) {
  const read = rangeReader();
  const sameEngine = previous.engineVersion === engineVersion;
  // Placement context reads the catalog and inventory, never the Rule list.
  // A materialized Rule-only draft shares these exact version inputs.
  const sameCatalog =
    sameEngine &&
    inventory === previous.inventory &&
    base.zones === previous.base.zones &&
    base.addresses === previous.base.addresses &&
    base.services === previous.base.services &&
    base.serviceGroups === previous.base.serviceGroups &&
    base.internalAddressSpace === previous.base.internalAddressSpace;
  const retained = sameCatalog ? publishedCoverage?.() : undefined;
  const before = versionContext(
    previous.base,
    previous.inventory,
    retained ?? resolveCoverage(previous.base, previous.inventory, read),
  );
  const after = sameCatalog
    ? { ...before, base }
    : versionContext(base, inventory, resolveCoverage(base, inventory, read));
  const {
    affected,
    targets: editTargets,
    candidateRuleIds,
  } = dependencies(before, after, movedRuleIds, layoutMoveIds);
  // Neither the placement index nor the retained rows prove what a different
  // engine would emit. Rebuild every active target from the pinned inputs.
  const targets = sameEngine ? editTargets : new Set(after.zones.keys());
  const byZone = new Map(previous.nsgs.map((n) => [n.zoneId, n]));
  const byNsg = new Map(
    previous.usage.map((u) => [u.managedNsgId.toLowerCase(), u]),
  );
  const previousIndex = new Map(previous.placements?.map((p) => [p.zoneId, p]));
  let indexed = sameEngine;
  for (const id of targets) {
    if (!indexed) break;
    const entry = previousIndex.get(id);
    if (entry) for (const rule of entry.ruleIds) candidateRuleIds.add(rule);
    else if (before.zones.has(id)) indexed = false;
  }
  const index = placementIndex(targets);
  const changed = targets.size
    ? translateTargets(
        base,
        inventory,
        previous.nsgs,
        after.coverage,
        targets,
        byZone,
        index,
        indexed ? candidateRuleIds : undefined,
      )
    : undefined;
  if (changed) {
    for (const nsg of changed.nsgs) byZone.set(nsg.zoneId, nsg);
    for (const usage of changed.usage)
      byNsg.set(usage.managedNsgId.toLowerCase(), usage);
  }
  const snapshot: TranslationSnapshot = {
    engineVersion,
    base,
    inventory,
    nsgs: base.zones.map((z) => required(byZone, z.id, "translated NSG")),
    usage: base.zones.map((z) =>
      required(byNsg, z.managedNsgId.toLowerCase(), "NSG usage"),
    ),
    placements: [
      ...(previous.placements ?? []).filter(
        (p) => after.zones.has(p.zoneId) && !targets.has(p.zoneId),
      ),
      ...entries(index),
    ],
  };
  const resources = previewResources(previous, snapshot);
  if (!sameEngine || layoutMoveIds.length) {
    const changedNsgs = new Set(
      resources.nsgs.map((n) => n.managedNsgId.toLowerCase()),
    );
    for (const zone of [...previous.base.zones, ...base.zones])
      if (changedNsgs.has(zone.managedNsgId.toLowerCase()))
        affected.add(zone.id);
  }
  return {
    snapshot,
    translatedNsgIds: changed ? changed.nsgs.map((n) => n.managedNsgId) : [],
    preview: {
      ...resources,
      affectedZoneIds: [...affected].sort(),
      usage: snapshot.usage,
    },
  };
}
