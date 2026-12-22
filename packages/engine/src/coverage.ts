import type { ObservedExternalAsg } from "@nsgfw/model/inventory";
import { workloadGroups } from "./managed-asg.js";
import {
  anyAddress,
  anyService,
  type Rule,
  type RuleBase,
  type ServiceObject,
} from "@nsgfw/model";
import { prefixList, rangeReader, zoneRangeIndex } from "./prefixes.js";
import { outsidePrefixes, zoneSpace } from "./egress.js";
import { targetInventory } from "./translation-result.js";
import type { PlacementInventory } from "./types.js";

export interface AddressSide {
  prefixes: string[];
  serviceTags: string[];
  any: boolean;
  asgIds?: string[];
  fallbacks?: { objectId: string; prefixes: string[] }[];
}

export interface PlacementCandidate {
  zoneId: string;
  direction: "inbound" | "outbound";
  source: AddressSide;
  destination: AddressSide;
  services: ServiceObject[];
}

export interface Member {
  zones: ReadonlySet<string>;
  prefixes?: readonly string[];
  tag?: string;
  any?: boolean;
  unknownPrefixes?: boolean;
  externalAsg?: {
    objectId: string;
    id: string;
    vnetId?: string;
    prefixesByZone: ReadonlyMap<string, readonly string[]>;
    referenceZones: ReadonlySet<string>;
    referenceFallback: readonly string[];
    referenceFallbackByZone: ReadonlyMap<string, readonly string[]>;
  };
}

export function addressSide(
  members: readonly Member[],
  referenceVnet?: string,
  ownZone?: string,
): AddressSide {
  if (members.some((member) => member.any))
    return { any: true, prefixes: [], serviceTags: [] };
  const prefixes: string[] = [];
  const serviceTags = new Set<string>();
  const asgIds: string[] = [];
  const fallbacks: NonNullable<AddressSide["fallbacks"]> = [];
  for (const member of members) {
    const asg = member.externalAsg;
    if (asg) {
      const reference =
        referenceVnet !== undefined &&
        asg.vnetId === referenceVnet &&
        (ownZone === undefined || asg.referenceZones.has(ownZone));
      if (reference) asgIds.push(asg.id);
      const fallback =
        (ownZone
          ? (reference ? asg.referenceFallbackByZone : asg.prefixesByZone).get(
              ownZone,
            )
          : reference
            ? asg.referenceFallback
            : member.prefixes) ?? [];
      if (fallback.length)
        fallbacks.push({ objectId: asg.objectId, prefixes: [...fallback] });
    } else {
      for (const prefix of member.prefixes ?? []) prefixes.push(prefix);
      if (member.tag) serviceTags.add(member.tag);
    }
  }
  return {
    any: false,
    prefixes: prefixList(prefixes),
    serviceTags: [...serviceTags].sort(),
    ...(asgIds.length && { asgIds }),
    ...(fallbacks.length && { fallbacks }),
  };
}

// Azure resource IDs compare case-insensitively. Rule base object IDs compare exactly.
function resources<T extends { readonly id: string }>(items: readonly T[]) {
  const index = new Map<string, T>();
  for (const item of items) {
    const id = item.id.toLowerCase();
    if (index.has(id))
      throw new RangeError(`Duplicate inventory resource: ${item.id}`);
    index.set(id, item);
  }
  return index;
}

export function required<T>(
  values: Map<string, T>,
  id: string,
  kind: string,
): T {
  const value = values.get(id);
  if (value === undefined) throw new RangeError(`Missing ${kind}: ${id}`);
  return value;
}

export function resolveCoverage(
  base: RuleBase,
  inventory: PlacementInventory,
  read = rangeReader(),
  { retainAddressMembers = true } = {},
) {
  const vnets = resources(inventory.vnets ?? []);
  const subnets = resources(inventory.subnets ?? []);
  const externalAsgs = resources(inventory.externalAsgs ?? []);
  const localFacts = targetInventory(inventory);
  const pinnedEndpoints = new Set(
    base.addresses.flatMap((o) =>
      o.kind === "managedAsg"
        ? o.workloads.flatMap((w) =>
            w.kind === "privateEndpoint"
              ? w.addresses.map((c) => c.subnetId.toLowerCase())
              : [],
          )
        : [],
    ),
  );
  const zoneSubnets = new Set(base.zones.map((z) => z.subnetId.toLowerCase()));
  const zonePrefixes = new Map<string, string[]>();
  const leaves = new Map<string, Member>();

  const zones = base.zones.map((zone) => {
    const subnet =
      inventory.subnets &&
      required(subnets, zone.subnetId.toLowerCase(), "Zone subnet");
    if (subnet && subnet.vnetId.toLowerCase() !== zone.vnetId.toLowerCase())
      throw new RangeError(
        `Zone VNet differs from inventoried subnet: ${zone.id}`,
      );
    const prefixes = prefixList(
      [...(subnet?.prefixes ?? zone.prefixes), ...zone.settings.extraPrefixes],
      read,
    );
    zonePrefixes.set(zone.id, prefixes);
    leaves.set(zone.id, { zones: new Set([zone.id]), prefixes });
    return subnet ? { ...zone, prefixes: [...subnet.prefixes] } : zone;
  });
  const outsideZonePrefixes = prefixList([
    ...inventory.outsideZonePrefixes,
    ...[...subnets.values()]
      .filter((s) => !zoneSubnets.has(s.id.toLowerCase()))
      .flatMap((s) => s.prefixes),
  ]);
  const zonesBySubnet = new Map(
    zones.map((z) => [z.subnetId.toLowerCase(), z.id]),
  );
  const addresses = new Map(base.addresses.map((a) => [a.id, a]));
  const services = new Map<string, ServiceObject>(
    base.services.map((s) => [s.id, s]),
  );
  services.set(anyService.id, anyService);
  const serviceGroups = new Map(
    base.serviceGroups.map((g) => [g.id, g.members]),
  );
  leaves.set(anyAddress.id, { zones: new Set(zonePrefixes.keys()), any: true });
  const byId = new Map(zones.map((z) => [z.id, z]));
  const order = new Map(zones.map((z, i) => [z.id, i]));
  const zonesByVnet = new Map<string, Set<string>>();
  for (const z of zones) {
    const id = z.vnetId.toLowerCase();
    const members = zonesByVnet.get(id) ?? new Set<string>();
    members.add(z.id);
    zonesByVnet.set(id, members);
  }
  let index: ReturnType<typeof zoneRangeIndex> | undefined;
  const intersections = () => (index ??= zoneRangeIndex(zonePrefixes, read));
  let space: ReturnType<typeof zoneSpace> | undefined;
  let outside: Set<string> | undefined;
  const outsideSet = () => (outside ??= outsidePrefixes(zones, inventory));

  function asgMember(
    objectId: string,
    asgId: string,
    members: ObservedExternalAsg["members"],
  ): Member {
    const configurations = members.flatMap((member) => member.addresses);
    const prefixesByZone = new Map<string, string[]>();
    const referenceFallbackByZone = new Map<string, string[]>();
    const referenceFallback: string[] = [];
    const referenceZones = new Set<string>();
    const memberVnets = new Set<string | undefined>();
    function addPrefix(
      index: Map<string, string[]>,
      zone: string,
      address: string,
    ) {
      const prefixes = index.get(zone) ?? [];
      prefixes.push(address);
      index.set(zone, prefixes);
    }
    for (const member of members) {
      for (const { subnetId, address, vnetId } of member.addresses) {
        const id = subnetId.toLowerCase();
        const zone = zonesBySubnet.get(id);
        if (zone) addPrefix(prefixesByZone, zone, address);
        if (member.privateEndpoint || address.includes(":")) {
          referenceFallback.push(address);
          if (zone) addPrefix(referenceFallbackByZone, zone, address);
        }
        if (member.privateEndpoint || address.includes(":")) continue;
        const recorded = subnets.get(id)?.vnetId.toLowerCase();
        const observed = vnetId?.toLowerCase();
        memberVnets.add(
          recorded && observed && recorded !== observed
            ? undefined
            : (observed ?? recorded),
        );
        if (zone && !address.includes(":")) referenceZones.add(zone);
      }
    }
    const vnetId = memberVnets.size === 1 ? [...memberVnets][0] : undefined;
    return {
      zones: new Set(prefixesByZone.keys()),
      prefixes: prefixList(
        configurations.map((c) => c.address),
        read,
      ),
      externalAsg: {
        objectId: objectId,
        id: asgId,
        prefixesByZone,
        referenceZones,
        referenceFallback,
        referenceFallbackByZone,
        ...(vnetId && { vnetId }),
      },
    };
  }

  function resolveLeaf(
    object: Exclude<
      RuleBase["addresses"][number],
      { kind: "addressGroup" | "managedAsg" }
    >,
  ): Member {
    switch (object.kind) {
      case "vnet": {
        const id = object.vnetId.toLowerCase();
        const { addressSpaces } = required(vnets, id, "inventory VNet");
        return {
          prefixes: addressSpaces,
          zones: zonesByVnet.get(id) ?? new Set(),
        };
      }
      case "subnet": {
        const subnet = required(
          subnets,
          object.subnetId.toLowerCase(),
          "inventory subnet",
        );
        return { prefixes: subnet.prefixes, zones: new Set() };
      }
      case "externalAsg": {
        const asg = externalAsgs.get(object.asgId.toLowerCase());
        return asgMember(
          object.id,
          object.asgId.toLowerCase(),
          asg && "members" in asg ? asg.members : [],
        );
      }
      case "serviceTag":
        return { tag: object.tag, zones: new Set() };
      case "ip":
      case "cidr": {
        const prefixes = [
          object.kind === "ip" ? object.address : object.prefix,
        ];
        const binding =
          object.vnetBinding &&
          new Set(object.vnetBinding.map((id) => id.toLowerCase()));
        const covered = new Set<string>();
        intersections()(read(prefixes[0] ?? ""), (id) => {
          if (
            !binding ||
            binding.has(required(byId, id, "Zone").vnetId.toLowerCase())
          )
            covered.add(id);
          return true;
        });
        return { prefixes, zones: covered };
      }
    }
  }

  const managedLeaves = new Map<string, Member[]>();
  // Shared subgroups are expanded once per selection, even in a deep diamond.
  function flatten(
    ids: readonly string[],
    inactive = false,
    allowMissing = false,
  ) {
    const stack = [...ids];
    const seen = new Set<string>();
    const members: Member[] = [];
    for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
      if (seen.has(id)) continue;
      seen.add(id);
      let member = leaves.get(id);
      if (!member) {
        if (allowMissing && !addresses.has(id)) {
          members.push({ zones: new Set(), unknownPrefixes: true });
          continue;
        }
        const object = required(addresses, id, "Address object or Zone");
        if (object.kind === "managedAsg") {
          let resolved = managedLeaves.get(id);
          if (!resolved) {
            resolved = [...workloadGroups(object)].map(([asg, workloads]) =>
              asgMember(
                id,
                asg,
                workloads.map((w) => ({
                  id: w.id,
                  ...(w.kind === "privateEndpoint" && {
                    privateEndpoint: true as const,
                  }),
                  addresses: w.addresses.map((c) => ({
                    ...c,
                    vnetId: w.vnetId,
                  })),
                })),
              ),
            );
            if (retainAddressMembers) managedLeaves.set(id, resolved);
          }
          members.push(...resolved);
          continue;
        }
        if (object.kind === "addressGroup") {
          for (const child of object.members) stack.push(child);
          continue;
        }
        // A disabled Rule may still need Approval. Its inventory object can
        // already be gone; keep known Zone membership and unknown reach.
        if (
          inactive &&
          object.kind === "subnet" &&
          !subnets.has(object.subnetId.toLowerCase())
        ) {
          member = { zones: new Set(), unknownPrefixes: true };
        } else if (
          inactive &&
          object.kind === "vnet" &&
          !vnets.has(object.vnetId.toLowerCase())
        ) {
          member = {
            zones: zonesByVnet.get(object.vnetId.toLowerCase()) ?? new Set(),
            unknownPrefixes: true,
          };
        } else {
          member = resolveLeaf(object);
          if (retainAddressMembers) leaves.set(id, member);
        }
      }
      members.push(member);
    }
    return members;
  }

  function selectedServices(ids: readonly string[]) {
    const members = new Set(ids.flatMap((id) => serviceGroups.get(id) ?? [id]));
    if (members.has(anyService.id)) return [anyService];
    return [...members].sort().map((id) => required(services, id, "Service"));
  }

  function* candidates(
    rule: Rule,
    targetZoneIds: Iterable<string> = zonePrefixes.keys(),
  ): Generator<PlacementCandidate> {
    if (!rule.enabled) return;
    const source = flatten(rule.source);
    const destination = flatten(rule.destination);
    const selected = selectedServices(rule.service);
    if (!source.length || !destination.length || !selected.length) return;

    function farSide(members: Member[]) {
      let constant: AddressSide | undefined;
      if (!members.some((m) => m.externalAsg))
        return () => (constant ??= addressSide(members));
      const cache = new Map<string | undefined, AddressSide>();
      return (vnet?: string) => {
        const previous = cache.get(vnet);
        if (previous) return previous;
        const side = addressSide(members, vnet);
        cache.set(vnet, side);
        return side;
      };
    }
    const farSource = farSide(source);
    const farDestination = farSide(destination);
    let targets = targetZoneIds;
    const members = [...source, ...destination];
    const hasAsg = members.some((m) => m.externalAsg);
    if (
      targetZoneIds instanceof Set &&
      members.reduce((n, m) => n + m.zones.size, 0) < targetZoneIds.size
    ) {
      targets = [...new Set(members.flatMap((m) => [...m.zones]))]
        .filter((id) => targetZoneIds.has(id))
        .sort(
          (a, b) =>
            required(order, a, "Zone order") - required(order, b, "Zone order"),
        );
    }
    for (const zoneId of targets) {
      let referenceVnet;
      if (hasAsg) {
        const zone = required(byId, zoneId, "Zone");
        const facts = localFacts(zone);
        if (
          !pinnedEndpoints.has(zone.subnetId.toLowerCase()) &&
          facts.hasPrivateEndpoint === false &&
          facts.asgUnsupported === false
        )
          referenceVnet = zone.vnetId.toLowerCase();
      }
      const ownSource = source.filter((m) => m.zones.has(zoneId));
      if (ownSource.length)
        yield {
          zoneId,
          direction: "outbound",
          source: addressSide(ownSource, referenceVnet, zoneId),
          destination: farDestination(referenceVnet),
          services: selected,
        };
      const ownDestination = destination.filter((m) => m.zones.has(zoneId));
      if (ownDestination.length)
        yield {
          zoneId,
          direction: "inbound",
          source: farSource(referenceVnet),
          destination: addressSide(ownDestination, referenceVnet, zoneId),
          services: selected,
        };
    }
  }

  function coveredZoneIds(ids: readonly string[]) {
    const members = flatten(ids);
    return [...zonePrefixes.keys()].filter((zoneId) =>
      members.some((member) => member.zones.has(zoneId)),
    );
  }

  return {
    read,
    outsideSet,
    get space() {
      return (space ??= zoneSpace(
        zonePrefixes,
        outsideSet(),
        read,
        intersections(),
      ));
    },
    vnets,
    externalAsgs,
    pinnedEndpoints,
    subnets,
    zones,
    zonePrefixes,
    zonesBySubnet,
    outsideZonePrefixes,
    candidates,
    coveredZoneIds,
    addressMembers: flatten,
  };
}
