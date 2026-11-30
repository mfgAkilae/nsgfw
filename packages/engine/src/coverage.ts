import {
  anyAddress,
  anyService,
  type Rule,
  type RuleBase,
  type ServiceObject,
} from "@nsgfw/model";
import { prefixList, rangeReader, zoneRangeIndex } from "./prefixes.js";
import { outsidePrefixes, zoneSpace } from "./egress.js";
import type { PlacementInventory } from "./types.js";

export interface AddressSide {
  prefixes: string[];
  serviceTags: string[];
  any: boolean;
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
}

function addressSide(members: Member[]): AddressSide {
  const any = members.some((member) => member.any);
  return {
    any,
    prefixes: any ? [] : prefixList(members.flatMap((m) => m.prefixes ?? [])),
    serviceTags: any
      ? []
      : [...new Set(members.flatMap((m) => (m.tag ? [m.tag] : [])))].sort(),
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

  function resolveLeaf(
    object: Exclude<RuleBase["addresses"][number], { kind: "addressGroup" }>,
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
    let farSource: AddressSide | undefined;
    let farDestination: AddressSide | undefined;
    let targets = targetZoneIds;
    const members = [...source, ...destination];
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
      const ownSource = source.filter((m) => m.zones.has(zoneId));
      if (ownSource.length)
        yield {
          zoneId,
          direction: "outbound",
          source: addressSide(ownSource),
          destination: (farDestination ??= addressSide(destination)),
          services: selected,
        };
      const ownDestination = destination.filter((m) => m.zones.has(zoneId));
      if (ownDestination.length)
        yield {
          zoneId,
          direction: "inbound",
          source: (farSource ??= addressSide(source)),
          destination: addressSide(ownDestination),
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
    subnets,
    zones,
    zonePrefixes,
    outsideZonePrefixes,
    candidates,
    coveredZoneIds,
    addressMembers: flatten,
  };
}
