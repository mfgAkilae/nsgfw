import { isDeepStrictEqual as equal } from "node:util";
import { anyAddress, type Rule, type RuleBase } from "@nsgfw/model";
import { required, resolveCoverage, type Member } from "./coverage.js";
import { entirelyInside } from "./egress.js";
import { addressUnion, firstOverlap, rangeReader } from "./prefixes.js";
import { targetInventory } from "./translation-result.js";
import type { PlacementInventory } from "./types.js";

function byId<T extends { id: string }>(items: readonly T[]) {
  return new Map(items.map((item) => [item.id, item]));
}

export function versionContext(
  base: RuleBase,
  inventory: PlacementInventory,
  read = rangeReader(),
) {
  const coverage = resolveCoverage(base, inventory, read);
  const zones = byId(coverage.zones);
  const localFacts = targetInventory(inventory);
  function destinationProof(members: readonly Member[]) {
    if (members.some((m) => m.any))
      return { outside: true, v4: false, v6: false };
    const addresses = addressUnion(
      members.flatMap((m) => m.prefixes ?? []),
      read,
    );
    const own = new Map<string, ReturnType<typeof addressUnion>>();
    const inside = (family: "ipv4" | "ipv6") =>
      entirelyInside(
        addresses.filter((r) => r.family === family),
        coverage.space,
        (id) => {
          if (!own.has(id))
            own.set(
              id,
              addressUnion(
                members
                  .filter((m) => m.zones.has(id))
                  .flatMap((m) => m.prefixes ?? []),
                read,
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
  inspect: Set<string>,
  proof: Set<string>,
) {
  const objects = (b: RuleBase) =>
    byId([...b.addresses, ...b.services, ...b.serviceGroups]);
  const left = objects(before);
  const right = objects(after);
  for (const id of new Set([...left.keys(), ...right.keys()])) {
    if (!equal(left.get(id), right.get(id))) changed.add(id);
  }
  if (!(changed.size || inspect.size || proof.size)) return;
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
  for (const set of [changed, inspect, proof])
    for (const id of set)
      for (const parent of parents.get(id) ?? []) set.add(parent);
}

/** Geometry affects IP/CIDR membership on either side and containment on the
 * destination only. Keep the two paths separate through nested groups. */
function inventorySelectors(
  before: Version,
  after: Version,
  geometry: Set<string>,
  changedVnets: Set<string>,
  inspect: Set<string>,
  zoneSubnetsChanged: boolean,
) {
  const proof = new Set<string>();
  const proofPrefixes = new Set(geometry);
  if (zoneSubnetsChanged || before.inventory !== after.inventory) {
    const left = before.coverage.outsideSet(),
      right = after.coverage.outsideSet();
    for (const p of left) if (!right.has(p)) proofPrefixes.add(p);
    for (const p of right) if (!left.has(p)) proofPrefixes.add(p);
  }
  const read = after.coverage.read;
  const movedSpace = addressUnion(geometry, read);
  const changedSpace = addressUnion(proofPrefixes, read);
  for (const { base, coverage } of [before, after]) {
    const touchesProof = (values: readonly string[]) =>
      values.some((p) => firstOverlap(read(p), changedSpace));
    if (changedSpace.length)
      for (const [id, prefixes] of coverage.zonePrefixes)
        if (touchesProof(prefixes)) proof.add(id);
    for (const object of base.addresses) {
      let prefixes: readonly string[] | undefined;
      if (object.kind === "vnet") {
        const id = object.vnetId.toLowerCase();
        const a = before.coverage.vnets.get(id)?.addressSpaces;
        const b = after.coverage.vnets.get(id)?.addressSpaces;
        if (changedVnets.has(id) || !equal(a, b)) inspect.add(object.id);
        prefixes = coverage.vnets.get(id)?.addressSpaces;
      } else if (object.kind === "subnet") {
        const id = object.subnetId.toLowerCase();
        if (
          !equal(
            before.coverage.subnets.get(id)?.prefixes,
            after.coverage.subnets.get(id)?.prefixes,
          )
        )
          inspect.add(object.id);
        prefixes = coverage.subnets.get(id)?.prefixes;
      } else if (object.kind === "ip" || object.kind === "cidr") {
        const prefix = object.kind === "ip" ? object.address : object.prefix;
        if (movedSpace.length && firstOverlap(read(prefix), movedSpace))
          inspect.add(object.id);
        prefixes = [prefix];
      }
      if (changedSpace.length && prefixes && touchesProof(prefixes))
        proof.add(object.id);
    }
  }
  return proof;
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
  const geometry = new Set<string>();
  const changedVnets = new Set<string>();
  const inspect = new Set<string>();
  let zoneSubnetsChanged = false;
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
    if (!old || !next) inspect.add(anyAddress.id);
    const vnetChanged =
      old?.vnetId.toLowerCase() !== next?.vnetId.toLowerCase();
    if (vnetChanged) {
      if (old) changedVnets.add(old.vnetId.toLowerCase());
      if (next) changedVnets.add(next.vnetId.toLowerCase());
    }
    const oldPrefixes = before.coverage.zonePrefixes.get(id);
    const newPrefixes = after.coverage.zonePrefixes.get(id);
    if (vnetChanged || !equal(oldPrefixes, newPrefixes)) {
      for (const p of oldPrefixes ?? []) geometry.add(p);
      for (const p of newPrefixes ?? []) geometry.add(p);
    }
    if (
      old?.subnetId.toLowerCase() !== next?.subnetId.toLowerCase() ||
      !equal(old?.prefixes, next?.prefixes)
    )
      zoneSubnetsChanged = true;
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
  const proof = inventorySelectors(
    before,
    after,
    geometry,
    changedVnets,
    inspect,
    zoneSubnetsChanged,
  );
  objectChanges(before.base, after.base, changedSelectors, inspect, proof);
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
          changedSelectors.has(ref),
        ),
    );
    const edited = !equal(old, next) || moved.has(id) || usesChangedObject;
    if (
      !edited &&
      ![old, next].some(
        (r) =>
          r &&
          (r.source.some((ref) => inspect.has(ref)) ||
            r.destination.some((ref) => inspect.has(ref) || proof.has(ref))),
      )
    )
      continue;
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
