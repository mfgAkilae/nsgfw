import { isDeepStrictEqual as equal } from "node:util";
import type { Rule, RuleBase } from "@nsgfw/model";
import { required, resolveCoverage, type Member } from "./coverage.js";
import { entirelyInside, zoneSpace } from "./egress.js";
import { addressUnion } from "./prefixes.js";
import { targetInventory } from "./translation-result.js";
import type { PlacementInventory } from "./types.js";

function byId<T extends { id: string }>(items: readonly T[]) {
  return new Map(items.map((item) => [item.id, item]));
}

export function versionContext(base: RuleBase, inventory: PlacementInventory) {
  const coverage = resolveCoverage(base, inventory);
  const zones = byId(coverage.zones);
  const localFacts = targetInventory(inventory);
  let space: ReturnType<typeof zoneSpace> | undefined;
  function destinationProof(members: readonly Member[]) {
    if (members.some((m) => m.any))
      return { outside: true, v4: false, v6: false };
    const geometry = (space ??= zoneSpace(
      coverage.zones.map((zone) => ({
        zone,
        prefixes: required(coverage.zonePrefixes, zone.id, "Zone prefixes"),
      })),
      inventory,
    ));
    const addresses = addressUnion(members.flatMap((m) => m.prefixes ?? []));
    const own = new Map<string, ReturnType<typeof addressUnion>>();
    const inside = (family: "ipv4" | "ipv6") =>
      entirelyInside(
        addresses.filter((r) => r.family === family),
        geometry,
        (id) => {
          if (!own.has(id))
            own.set(
              id,
              addressUnion(
                members
                  .filter((m) => m.zones.has(id))
                  .flatMap((m) => m.prefixes ?? []),
              ),
            );
          return own.get(id);
        },
      );
    const v4 = inside("ipv4");
    const v6 = inside("ipv6");
    return {
      outside: members.some((m) => !!m.tag || m.unknownPrefixes) || !v4 || !v6,
      v4,
      v6,
    };
  }
  const destinations = new Map<
    string,
    { members: Member[]; proof: ReturnType<typeof destinationProof> }
  >();
  function ruleScope(rule: Rule) {
    const key = JSON.stringify([rule.enabled, rule.destination]);
    let target = destinations.get(key);
    if (!target) {
      const members = coverage.addressMembers(rule.destination, !rule.enabled);
      target = { members, proof: destinationProof(members) };
      destinations.set(key, target);
    }
    return {
      source: coverage.addressMembers(rule.source, !rule.enabled),
      destination: target.members,
      proof: target.proof,
    };
  }
  return { base, inventory, coverage, zones, localFacts, ruleScope };
}

type Version = ReturnType<typeof versionContext>;

function objectChanges(
  before: RuleBase,
  after: RuleBase,
  changed: Set<string>,
) {
  const objects = (b: RuleBase) =>
    byId([...b.addresses, ...b.services, ...b.serviceGroups]);
  const left = objects(before);
  const right = objects(after);
  for (const id of new Set([...left.keys(), ...right.keys()])) {
    if (!equal(left.get(id), right.get(id))) changed.add(id);
  }
  const parents = new Map<string, Set<string>>();
  for (const entries of [left, right]) {
    for (const o of entries.values()) {
      if (!("members" in o)) continue;
      for (const member of o.members) {
        const ids = parents.get(member) ?? new Set<string>();
        ids.add(o.id);
        parents.set(member, ids);
      }
    }
  }
  // Set iteration visits newly inserted parents, including every level of a diamond.
  for (const id of changed)
    for (const parent of parents.get(id) ?? []) changed.add(parent);
  return changed;
}

// Length of the longest increasing subsequence ending at each position.
function stableLengths(indices: readonly number[]) {
  const tails: number[] = [];
  return indices.map((index) => {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((tails[mid] ?? Infinity) < index) lo = mid + 1;
      else hi = mid;
    }
    tails[lo] = index;
    return lo + 1;
  });
}

// Retained operations identify actual moves. For snapshot-only comparisons,
// keep Rules present in every longest unchanged subsequence. This excludes
// neighbours shifted by an insert, delete or unambiguous move.
function movedRules(
  before: RuleBase,
  after: RuleBase,
  explicit: readonly string[],
) {
  const moved = new Set(explicit);
  const old = new Map(before.rules.map((r, i) => [r.id, i]));
  const common = after.rules.filter((r) => old.has(r.id) && !moved.has(r.id));
  const order = common.map((r) =>
    required(old, r.id, "previous Rule position"),
  );
  if (order.every((p, i) => p > (order[i - 1] ?? -1))) return moved;
  const left = stableLengths(order);
  const right = stableLengths(order.toReversed().map((i) => -i)).reverse();
  const longest = left.reduce((a, b) => Math.max(a, b), 0);
  const alternatives = new Map<number, number>();
  for (const [i, depth] of left.entries()) {
    if (depth + (right[i] ?? 0) === longest + 1)
      alternatives.set(depth, (alternatives.get(depth) ?? 0) + 1);
  }
  for (const [i, r] of common.entries()) {
    const depth = left[i] ?? 0;
    if (
      depth + (right[i] ?? 0) !== longest + 1 ||
      alternatives.get(depth) !== 1
    )
      moved.add(r.id);
  }
  return moved;
}

function translationFields(rule?: Rule) {
  if (!rule?.enabled) return undefined;
  return [rule.name, rule.action, rule.source, rule.destination, rule.service];
}

function zoneIds(members: readonly Member[]) {
  return new Set(members.flatMap((m) => [...m.zones]));
}

export function dependencies(
  before: Version,
  after: Version,
  movedRuleIds: readonly string[],
) {
  const affected = new Set<string>();
  const targets = new Set<string>();
  const changedSelectors = new Set<string>();
  const candidateRuleIds = new Set<string>();
  const internalChanged = !equal(
    before.base.internalAddressSpace,
    after.base.internalAddressSpace,
  );
  let geometryChanged = false;
  for (const id of new Set([...before.zones.keys(), ...after.zones.keys()])) {
    const old = before.zones.get(id);
    const next = after.zones.get(id);
    if (!equal(old, next)) {
      affected.add(id);
      targets.add(id);
    }
    if (
      !equal(old?.prefixes, next?.prefixes) ||
      !equal(old?.settings.extraPrefixes, next?.settings.extraPrefixes)
    )
      changedSelectors.add(id);
    if (old && next) {
      const oldFacts = before.localFacts(old);
      const newFacts = after.localFacts(next);
      if (!equal(oldFacts, newFacts)) targets.add(id);
      if (oldFacts.gateway !== newFacts.gateway) affected.add(id);
    }
    if (
      old?.vnetId !== next?.vnetId ||
      old?.subnetId.toLowerCase() !== next?.subnetId.toLowerCase() ||
      !equal(old?.prefixes, next?.prefixes) ||
      !equal(
        before.coverage.zonePrefixes.get(id),
        after.coverage.zonePrefixes.get(id),
      )
    )
      geometryChanged = true;
    if (
      internalChanged &&
      [old, next].some(
        (z) => z?.settings.egressPosture === "destination-enforced",
      )
    ) {
      affected.add(id);
      targets.add(id);
    }
  }
  const changedObjects = objectChanges(
    before.base,
    after.base,
    changedSelectors,
  );
  const checkSelectors =
    geometryChanged ||
    !equal(before.inventory.subnets, after.inventory.subnets) ||
    !equal(before.inventory.vnets, after.inventory.vnets) ||
    !equal(
      before.inventory.outsideZonePrefixes,
      after.inventory.outsideZonePrefixes,
    ) ||
    !equal(
      before.inventory.privateEndpointSubnetIds,
      after.inventory.privateEndpointSubnetIds,
    );
  const oldRules = byId(before.base.rules);
  const newRules = byId(after.base.rules);
  const moved = movedRules(before.base, after.base, movedRuleIds);
  for (const id of new Set([...oldRules.keys(), ...newRules.keys()])) {
    const old = oldRules.get(id);
    const next = newRules.get(id);
    const usesChangedObject = [old, next].some(
      (r) =>
        r &&
        [...r.source, ...r.destination, ...r.service].some((ref) =>
          changedObjects.has(ref),
        ),
    );
    const edited = !equal(old, next) || moved.has(id) || usesChangedObject;
    if (!edited && !checkSelectors) continue;
    const previous = old && before.ruleScope(old);
    const current = next && after.ruleScope(next);
    const selectorsChanged =
      !equal(previous?.source, current?.source) ||
      !equal(previous?.destination, current?.destination);
    const proofChanged = !equal(previous?.proof, current?.proof);
    if (!edited && !selectorsChanged && !proofChanged) continue;
    candidateRuleIds.add(id);
    const placementChanged =
      moved.has(id) ||
      usesChangedObject ||
      selectorsChanged ||
      !equal(translationFields(old), translationFields(next));
    for (const [version, rule, scope] of [
      [before, old, previous],
      [after, next, current],
    ] as const) {
      if (!scope || !rule) continue;
      for (const zone of zoneIds(scope.destination)) {
        affected.add(zone);
        if (rule.enabled && placementChanged) targets.add(zone);
      }
      for (const zone of zoneIds(scope.source)) {
        const strict =
          version.zones.get(zone)?.settings.egressPosture === "strict";
        if (strict || scope.proof.outside) affected.add(zone);
        if (
          rule.enabled &&
          (placementChanged ||
            (proofChanged && !strict && rule.action === "deny"))
        )
          targets.add(zone);
      }
    }
  }
  return {
    affected,
    candidateRuleIds,
    targets: new Set([...targets].filter((id) => after.zones.has(id))),
  };
}
