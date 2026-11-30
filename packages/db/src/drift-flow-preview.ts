import { compareSubnetPolicies } from "@nsgfw/engine";
import { parseAddress, parseCidr, type Zone } from "@nsgfw/model";
import type { NetworkObservation, ObservedNsg } from "@nsgfw/model/inventory";
import type { DriftDifference } from "@nsgfw/model/deployments";
import type { ArmBaseline } from "@nsgfw/model/environments";

export function driftFlowPreview(
  zone: Zone,
  resourceId: string,
  network: NetworkObservation | null | undefined,
  binding: Pick<
    NetworkObservation["subnets"][number],
    "nsgId" | "prefixes"
  > | null,
  target: ArmBaseline | null,
  differences: DriftDifference[],
) {
  if (!target || !network || !binding) return;
  try {
    const key = (id: string) => id.toLowerCase();
    const subnetId = key(zone.subnetId),
      vnetId = key(zone.vnetId),
      nsgId = key(zone.managedNsgId);
    const nsgPath =
      /^\/subscriptions\/([^/]+)\/resourcegroups\/[^/]+\/providers\/microsoft\.network\/networksecuritygroups\/[^/]+$/;
    const subnets = network.subnets.filter((s) => key(s.id) === subnetId);
    const vnets = network.vnets.filter((v) => key(v.id) === vnetId);
    const subnet = subnets[0],
      vnet = vnets[0];
    if (
      !subnet ||
      subnets.length !== 1 ||
      !vnet ||
      vnets.length !== 1 ||
      !/^\/subscriptions\/[^/]+\/resourcegroups\/[^/]+\/providers\/microsoft\.network\/virtualnetworks\/[^/]+$/.test(
        vnetId,
      ) ||
      nsgPath.exec(nsgId)?.[1] !== vnetId.split("/")[2] ||
      subnetId.slice(0, subnetId.lastIndexOf("/subnets/")) !== vnetId ||
      !/^.+\/subnets\/[^/]+$/.test(subnetId) ||
      key(subnet.vnetId) !== vnetId ||
      !subnet.region ||
      key(subnet.region) !== key(vnet.region) ||
      (subnet.nsgId !== null && typeof subnet.nsgId !== "string") ||
      (target.kind === "nsg" &&
        target.location?.toLowerCase() !== key(vnet.region)) ||
      key(resourceId) !== (target.kind === "subnet" ? subnetId : nsgId) ||
      !Array.isArray(binding.prefixes) ||
      (binding.nsgId === null
        ? subnet.nsgId !== null
        : typeof binding.nsgId !== "string" ||
          key(binding.nsgId) !== subnet.nsgId?.toLowerCase()) ||
      JSON.stringify(subnet.prefixes.toSorted()) !==
        JSON.stringify(binding.prefixes.toSorted()) ||
      !subnet.prefixes.length ||
      JSON.stringify(subnet.prefixes.toSorted()) !==
        JSON.stringify(zone.prefixes.toSorted())
    )
      return;
    const snapshots = [
      ...(network.nsgs ?? []),
      ...(network.managedNsgs ?? []).map((m) => m.snapshot),
    ];
    const attachment = subnet.nsgId?.toLowerCase() ?? null;
    const observed = (id: unknown) => {
      if (id === null) return null;
      if (
        typeof id !== "string" ||
        nsgPath.exec(key(id))?.[1] !== vnetId.split("/")[2]
      )
        return;
      const matches = snapshots.filter((n) => key(n.id) === key(id));
      const n = matches[0];
      if (
        !n ||
        matches.length !== 1 ||
        !Array.isArray(n.nicIds) ||
        !Array.isArray(n.subnetIds) ||
        n.nicIds.length
      )
        return;
      const inverse = network.subnets.filter(
        (s) => s.nsgId && key(s.nsgId) === key(id),
      );
      if (
        inverse.some((s) => key(s.id) !== subnetId) ||
        n.subnetIds.length !== inverse.length ||
        n.subnetIds.some((s) => key(s) !== subnetId)
      )
        return;
      return n;
    };
    if (
      snapshots.some(
        (n) =>
          (!Array.isArray(n.subnetIds) ||
            n.subnetIds.some((s) => key(s) === subnetId)) &&
          key(n.id) !== attachment,
      )
    )
      return;
    const inventory = {
      subnets: network.subnets,
      vnets: network.vnets,
      applicationGatewayV2SubnetIds: [],
      outsideZonePrefixes: [],
    };
    if (
      !subnet.prefixes.every((p) => {
        const [ip, bits] = parseCidr(p);
        return vnet.addressSpaces.some((space) => {
          const [base, len] = parseCidr(space);
          return (
            ip.kind() === base.kind() && bits >= len && ip.match(base, len)
          );
        });
      })
    )
      return;
    let before: ObservedNsg | null, after: ObservedNsg | null;
    if (target.kind === "subnet") {
      const change = differences.find(
        (d) => d.field === "networkSecurityGroup",
      );
      if (!change) return;
      const actual: unknown = JSON.parse(change.azure);
      const desired: unknown = JSON.parse(change.deployed);
      if (
        (typeof actual === "string" ? key(actual) : actual) !== attachment ||
        (typeof desired === "string" ? key(desired) : desired) !==
          (target.nsgId?.toLowerCase() ?? null)
      )
        return;
      const old = observed(actual),
        next = observed(target.nsgId);
      if (old === undefined || next === undefined) return;
      before = old;
      after = next;
    } else {
      const current = observed(nsgId);
      if (attachment !== nsgId || !current || !("rules" in target)) return;
      if (
        differences.some(
          (d) =>
            !d.field.startsWith("securityRules/") &&
            !d.field.startsWith("tags/"),
        )
      )
        return;
      const rules = (target.rules as ObservedNsg["rules"]).map((r) => ({
        ...r,
        id: r.name,
      }));
      after = {
        id: zone.managedNsgId,
        name: zone.name,
        subnetIds: [zone.subnetId],
        nicIds: [],
        rules,
      };
      const live = new Map(rules.map((r) => [r.name.toLowerCase(), r]));
      for (const d of differences.filter((d) =>
        d.field.startsWith("securityRules/"),
      )) {
        const name = d.field.slice("securityRules/".length);
        const properties = JSON.parse(d.azure) as Record<
          string,
          unknown
        > | null;
        if (properties === null) live.delete(name);
        else live.set(name, { name, id: name, properties });
      }
      before = { ...after, rules: [...live.values()] };
      if (
        current.rules.length + before.rules.length > 128 ||
        compareSubnetPolicies(zone, inventory, current, before).length
      )
        return;
    }
    if ((before?.rules.length ?? 0) + (after?.rules.length ?? 0) > 128) return;
    const changes = compareSubnetPolicies(zone, inventory, before, after);
    if (
      changes.some(({ direction, witness }) => {
        const local = parseAddress(
          direction === "inbound" ? witness.destination : witness.source,
        );
        return !subnet.prefixes.some((p) => {
          const [base, len] = parseCidr(p);
          return base.kind() === local.kind() && local.match(base, len);
        });
      })
    )
      return;
    return changes.map(({ access, direction, witness: w }) => ({
      opens: access === "allow",
      flow:
        direction +
        " " +
        w.protocol +
        " " +
        w.source +
        ":" +
        String(w.sourcePort) +
        " → " +
        w.destination +
        ":" +
        String(w.destinationPort) +
        (w.insideTags.length || w.outsideTags.length
          ? " " +
            JSON.stringify({ inside: w.insideTags, outside: w.outsideTags })
          : ""),
    }));
  } catch {
    return undefined;
  }
}
