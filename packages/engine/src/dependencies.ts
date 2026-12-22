import { objectWorkloads } from "./managed-asg.js";
import { isDeepStrictEqual as equal } from "node:util";
import { anyAddress, type Rule, type RuleBase } from "@nsgfw/model";
import {
  addressSide,
  required,
  resolveCoverage,
  type Member,
} from "./coverage.js";
import { entirelyInside, sideRanges } from "./egress.js";
import { partitions } from "./packing.js";
import {
  addressUnion,
  firstOverlap,
  rangeReader,
  type AddressRange,
} from "./prefixes.js";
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
    const own = new Map<string, ReturnType<typeof addressUnion>>();
    const inside = (ranges: readonly AddressRange[]) =>
      entirelyInside(ranges, coverage.space, (id) => {
        if (!own.has(id))
          own.set(
            id,
            addressUnion(
              members
                .filter((m) => m.zones.has(id))
                .flatMap(
                  (m) =>
                    m.externalAsg?.prefixesByZone.get(id) ?? m.prefixes ?? [],
                ),
              read,
            ),
          );
        return own.get(id);
      });
    const any = members.some((m) => m.any);
    const outsideAddresses = any
      ? []
      : [...new Set(members.flatMap((m) => m.prefixes ?? []))].filter(
          (prefix) => !inside([read(prefix)]),
        );
    return {
      outside:
        any ||
        outsideAddresses.length > 0 ||
        members.some((m) => !!m.tag || m.unknownPrefixes),
      outsideAddresses,
      asgVnets: members.flatMap((m) => m.externalAsg?.vnetId ?? []),
      rows: (referenceVnet?: string) =>
        partitions(addressSide(members, referenceVnet)).map(
          ({ key, values }) => {
            const ranges = sideRanges(values, read);
            return { key, inside: !!ranges && inside(ranges) };
          },
        ),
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
type Proof = ReturnType<Version["ruleScope"]>["proof"];

/** Step 5 decides per packed row, and one address outside Zones settles only
 * its own row. Zones in the VNet of an ASG write the reference and pack other
 * rows than the Zones elsewhere. No row can change while the same addresses
 * lie outside, which spares most Rules the packing. */
function proofChanges(before: Proof, after: Proof) {
  if (equal(before.outsideAddresses, after.outsideAddresses)) return false;
  return [undefined, ...new Set([...before.asgVnets, ...after.asgVnets])].some(
    (vnet) => !equal(before.rows(vnet), after.rows(vnet)),
  );
}

/** Whether a Zone's NSGs write ASG references. Only then does its inbound
 * deny toward an ASG object count as enforcement that lets Step 5 leave the
 * source-side deny out, so a switch changes the source Zones' NSGs. */
function writesAsgReferences(
  version: Version,
  zone: NonNullable<ReturnType<Version["zones"]["get"]>>,
) {
  const facts = version.localFacts(zone);
  return (
    !version.coverage.pinnedEndpoints.has(zone.subnetId.toLowerCase()) &&
    facts.hasPrivateEndpoint === false &&
    facts.asgUnsupported === false
  );
}

/** ADR 0006: switching automatic adoption affects the Zones that hold the
 * Object's members, because its Approval covers their future changes. */
function adoptionSwitches({ base, inventory }: Version) {
  const asgs = new Map(
    inventory.externalAsgs?.map((a) => [a.id.toLowerCase(), a]),
  );
  const switches = new Map<string, { on: boolean; subnets: string[] }>();
  for (const o of base.addresses) {
    if (o.kind !== "managedAsg" && o.kind !== "externalAsg") continue;
    const asg =
      o.kind === "externalAsg" ? asgs.get(o.asgId.toLowerCase()) : undefined;
    const addresses =
      o.kind === "managedAsg"
        ? o.workloads.flatMap((w) => w.addresses)
        : asg && "members" in asg
          ? asg.members.flatMap((m) => m.addresses)
          : [];
    switches.set(o.id, {
      on: !!o.adoptMemberChanges,
      subnets: addresses.map((c) => c.subnetId.toLowerCase()),
    });
  }
  return switches;
}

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
      } else if (object.kind === "managedAsg") {
        if (zoneSubnetsChanged) inspect.add(object.id);
        prefixes = object.workloads.flatMap((w) =>
          w.addresses.map((c) => c.address),
        );
      } else if (object.kind === "externalAsg") {
        const id = object.asgId.toLowerCase();
        if (
          !equal(
            before.coverage.externalAsgs.get(id),
            after.coverage.externalAsgs.get(id),
          ) ||
          before.inventory.subnets !== after.inventory.subnets
        )
          inspect.add(object.id);
        const asg = coverage.externalAsgs.get(id);
        if (asg && "members" in asg)
          prefixes = asg.members.flatMap((member) =>
            member.addresses.map((c) => c.address),
          );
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

// Exclude known moves, then include both participants in every remaining
// order reversal. Either side of a reversal could have been moved as a block.
function movedRules(
  before: RuleBase,
  after: RuleBase,
  explicit: readonly string[],
  layout: readonly string[],
) {
  const moved = new Set(explicit);
  const old = new Map(before.rules.map((r, i) => [r.id, i]));
  const known = new Set([...explicit, ...layout]);
  const common = after.rules.filter((r) => old.has(r.id) && !known.has(r.id));
  let largest = -1;
  for (const rule of common) {
    const position = required(old, rule.id, "previous Rule position");
    if (position < largest) moved.add(rule.id);
    largest = Math.max(largest, position);
  }
  let smallest = Infinity;
  for (const rule of common.reverse()) {
    const position = required(old, rule.id, "previous Rule position");
    if (position > smallest) moved.add(rule.id);
    smallest = Math.min(smallest, position);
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
  layoutMoveIds: readonly string[] = [],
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
  const referencesSwitched = new Set<string>();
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
      if (
        !equal(oldFacts, newFacts) ||
        before.coverage.pinnedEndpoints.has(old.subnetId.toLowerCase()) !==
          after.coverage.pinnedEndpoints.has(next.subnetId.toLowerCase())
      )
        targets.add(id);
      if (oldFacts.gateway !== newFacts.gateway) affected.add(id);
      if (writesAsgReferences(before, old) !== writesAsgReferences(after, next))
        referencesSwitched.add(id);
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
  const oldMembers = objectWorkloads(before.base.addresses);
  const newMembers = objectWorkloads(after.base.addresses);
  for (const id of new Set([...oldMembers.keys(), ...newMembers.keys()])) {
    const a = oldMembers.get(id),
      b = newMembers.get(id);
    if (equal(a, b)) continue;
    for (const [entry, version] of [
      [a, before],
      [b, after],
    ] as const) {
      for (const c of entry?.member.addresses ?? []) {
        const zone = version.coverage.zonesBySubnet.get(
          c.subnetId.toLowerCase(),
        );
        if (zone) affected.add(zone);
      }
    }
  }
  const oldSwitches = adoptionSwitches(before);
  const newSwitches = adoptionSwitches(after);
  for (const id of new Set([...oldSwitches.keys(), ...newSwitches.keys()])) {
    const a = oldSwitches.get(id),
      b = newSwitches.get(id);
    if (!!a?.on === !!b?.on) continue;
    for (const [entry, version] of [
      [a, before],
      [b, after],
    ] as const)
      for (const subnetId of entry?.subnets ?? []) {
        const zone = version.coverage.zonesBySubnet.get(subnetId);
        if (zone) affected.add(zone);
      }
  }
  const oldRules = byId(before.base.rules);
  const newRules = byId(after.base.rules);
  const moved = movedRules(
    before.base,
    after.base,
    movedRuleIds,
    layoutMoveIds,
  );
  const layoutMoves = new Set(layoutMoveIds);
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
    const layoutMoved = layoutMoves.has(id);
    const denyNearSwitch =
      referencesSwitched.size > 0 &&
      [old, next].some((r) => r?.action === "deny");
    if (
      !edited &&
      !layoutMoved &&
      !denyNearSwitch &&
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
    // Changed selectors already cover every Zone that a new proof could reach.
    const proofChanged =
      !selectorsChanged &&
      !!previous &&
      !!current &&
      proofChanges(previous.proof, current.proof);
    const referenceSwitched =
      denyNearSwitch &&
      [previous, current].some(
        (scope) =>
          scope &&
          [...zoneIds(scope.destination)].some((zone) =>
            referencesSwitched.has(zone),
          ),
      );
    const affectsScope = edited || selectorsChanged || proofChanged;
    if (!affectsScope && !layoutMoved && !referenceSwitched) continue;
    candidateRuleIds.add(id);
    const placementChanged =
      moved.has(id) ||
      layoutMoved ||
      usesChangedObject ||
      selectorsChanged ||
      !equal(translationFields(old), translationFields(next));
    for (const [version, rule, scope] of [
      [before, old, previous],
      [after, next, current],
    ] as const) {
      if (!scope || !rule) continue;
      for (const zone of zoneIds(scope.destination)) {
        if (affectsScope) affected.add(zone);
        if (rule.enabled && placementChanged) targets.add(zone);
      }
      for (const zone of zoneIds(scope.source)) {
        const strict =
          version.zones.get(zone)?.settings.egressPosture === "strict";
        if (affectsScope && (strict || scope.proof.outside)) affected.add(zone);
        if (
          rule.enabled &&
          (placementChanged ||
            ((proofChanged || referenceSwitched) &&
              !strict &&
              rule.action === "deny"))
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
