import {
  anyAddress,
  networkAddress,
  parseAddress,
  parseCidr,
  type RuleBase,
  type Zone,
} from "@nsgfw/model";
import ipaddr from "ipaddr.js";
import { required, type resolveCoverage } from "../coverage.js";
import { addressUnion, coveredBy, overlap } from "../prefixes.js";
import type { PlacementInventory } from "../types.js";
import type { ImportNote, ImportProvenance } from "./types.js";

export class UnsupportedMatch extends Error {}

export function contains(
  prefixes: readonly string[],
  parts: readonly string[],
) {
  const union = addressUnion(prefixes);
  return addressUnion(parts).every((p) => coveredBy(p, union));
}

export function isPrefix(value: string) {
  // An interface scope on an IPv6 address cannot be represented by an NSG.
  if (value.includes("%")) return false;
  return value.includes("/")
    ? ipaddr.isValidCIDR(value)
    : ipaddr.isValid(value);
}

export function addressMapper(
  base: RuleBase,
  inventory: PlacementInventory,
  coverage: ReturnType<typeof resolveCoverage>,
  zone: Zone,
  nextId: () => string,
  notes: ImportNote[],
) {
  const zonePrefixes = (id: string) =>
    required(coverage.zonePrefixes, id, "Zone prefixes");
  const own = zonePrefixes(zone.id);
  const connected = new Set([zone.vnetId.toLowerCase()]);
  const local = inventory.vnets?.find(
    (v) => v.id.toLowerCase() === zone.vnetId.toLowerCase(),
  );
  for (const p of local?.peerings ?? [])
    if (p.connected && p.allowVirtualNetworkAccess && p.coversWholeVnet)
      connected.add(p.remoteVnetId.toLowerCase());
  function exact(values: readonly string[], prefix: string) {
    return contains(values, [prefix]) && contains([prefix], values);
  }
  function save(object: RuleBase["addresses"][number]) {
    base.addresses.push(object);
    return object.id;
  }
  function prefixObject(
    prefix: string,
    origin: ImportProvenance,
    far: boolean,
  ) {
    const parts = [prefix];
    // A Zone with multiple prefixes is an exact match only as a whole.
    if (far) {
      const z = coverage.zones.find(
        (z) =>
          connected.has(z.vnetId.toLowerCase()) &&
          exact(zonePrefixes(z.id), prefix),
      );
      if (z) return z.id;
    }
    const matchingZones = coverage.zones.filter((z) =>
      overlap(parts, zonePrefixes(z.id)),
    );
    const binding = matchingZones.some(
      (z) => !connected.has(z.vnetId.toLowerCase()),
    )
      ? [...connected].sort()
      : undefined;
    for (const a of base.addresses) {
      if (a.kind !== "cidr" && a.kind !== "ip") continue;
      if (!exact([a.kind === "cidr" ? a.prefix : a.address], prefix)) continue;
      const bound = a.vnetBinding?.map((v) => v.toLowerCase());
      if (!bound && !binding) return a.id;
      if (
        bound &&
        bound.every((id) => connected.has(id)) &&
        [...connected].every((id) => bound.includes(id))
      )
        return a.id;
    }
    if (far) {
      const subnet = inventory.subnets?.find(
        (s) =>
          connected.has(s.vnetId.toLowerCase()) &&
          exact(s.prefixes, prefix) &&
          !base.zones.some(
            (z) => z.subnetId.toLowerCase() === s.id.toLowerCase(),
          ),
      );
      if (subnet)
        return (
          base.addresses.find(
            (a) =>
              a.kind === "subnet" &&
              a.subnetId.toLowerCase() === subnet.id.toLowerCase(),
          )?.id ??
          save({
            kind: "subnet",
            id: nextId(),
            name: subnet.id,
            subnetId: subnet.id,
          })
        );
      const vnet = inventory.vnets?.find(
        (v) =>
          connected.has(v.id.toLowerCase()) && exact(v.addressSpaces, prefix),
      );
      if (vnet)
        return (
          base.addresses.find(
            (a) =>
              a.kind === "vnet" &&
              a.vnetId.toLowerCase() === vnet.id.toLowerCase(),
          )?.id ??
          save({ kind: "vnet", id: nextId(), name: vnet.id, vnetId: vnet.id })
        );
    }
    const id = nextId();
    if (binding)
      notes.push({
        severity: "info",
        code: "vnetBinding",
        origin,
        objectId: id,
        vnetIds: binding,
      });
    const fields = {
      id,
      name: prefix,
      ...(binding ? { vnetBinding: binding } : {}),
    };
    const [address, bits] = prefix.includes("/")
      ? parseCidr(prefix)
      : [parseAddress(prefix), undefined];
    if (bits === undefined || bits === (address.kind() === "ipv4" ? 32 : 128))
      return save({ ...fields, kind: "ip", address: address.toString() });
    return save({
      ...fields,
      kind: "cidr",
      prefix: networkAddress(prefix).toString() + "/" + String(bits),
    });
  }
  return (
    values: readonly string[],
    far: boolean,
    origin: ImportProvenance,
  ) => {
    if (!values.length) throw new UnsupportedMatch("empty address selection");
    if (values.includes("*")) return [far ? anyAddress.id : zone.id];
    if (!far && values.some((v) => v.toLowerCase() === "virtualnetwork"))
      return [zone.id];
    const prefixes = values.filter(isPrefix);
    if (!far && contains(prefixes, own)) return [zone.id];
    const ids = new Set<string>();
    for (const value of values) {
      if (far && value.startsWith("/")) {
        const id = value.toLowerCase();
        const address = base.addresses.find(
          (object) =>
            object.kind === "externalAsg" && object.asgId.toLowerCase() === id,
        );
        const verified = inventory.externalAsgs?.some(
          (asg) =>
            asg.id.toLowerCase() === id && "members" in asg && !asg.missing,
        );
        if (!address || !verified) throw new UnsupportedMatch(value);
        ids.add(address.id);
      } else if (!isPrefix(value)) {
        if (!far || !/^[A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z0-9]+)*$/.test(value))
          throw new UnsupportedMatch(value);
        const tag =
          value.toLowerCase() === "virtualnetwork" ? "VirtualNetwork" : value;
        if (tag === "VirtualNetwork")
          notes.push({
            severity: "warning",
            code: "oneSidedVirtualNetwork",
            origin,
          });
        ids.add(
          base.addresses.find(
            (a) =>
              a.kind === "serviceTag" &&
              a.tag.toLowerCase() === tag.toLowerCase(),
          )?.id ?? save({ id: nextId(), kind: "serviceTag", name: tag, tag }),
        );
      } else if (far) ids.add(prefixObject(value, origin, true));
      else
        for (const p of own) {
          if (overlap([value], [p]))
            ids.add(
              prefixObject(contains([value], [p]) ? p : value, origin, false),
            );
        }
    }
    return [...ids];
  };
}
