import { compareSubnetPolicies } from "@nsgfw/engine";
import type { Zone } from "@nsgfw/model";
import type { NetworkObservation, ObservedNsg } from "@nsgfw/model/inventory";
import type { DriftDifference } from "@nsgfw/model/deployments";
import type { ArmBaseline } from "@nsgfw/model/environments";

export function driftFlowPreview(
  zone: Zone,
  network: NetworkObservation | null | undefined,
  target: ArmBaseline | null,
  differences: DriftDifference[],
) {
  if (!target) return;
  if (
    target.kind !== "subnet" &&
    differences.every((d) => d.field.startsWith("tags/"))
  )
    return [];
  if (
    !network?.vnets.some(
      (v) => v.id.toLowerCase() === zone.vnetId.toLowerCase(),
    )
  )
    return;
  const inventory = {
    subnets: network.subnets,
    vnets: network.vnets,
    applicationGatewayV2SubnetIds: [],
    outsideZonePrefixes: [],
  };
  try {
    let before: ObservedNsg | null, after: ObservedNsg | null;
    if (target.kind === "subnet") {
      const change = differences.find(
        (d) => d.field === "networkSecurityGroup",
      );
      if (!change) return;
      const observed = (id: unknown) =>
        id === null
          ? null
          : typeof id === "string"
            ? (network.nsgs?.find(
                (n) => n.id.toLowerCase() === id.toLowerCase(),
              ) ??
              network.managedNsgs?.find(
                (n) => n.snapshot.id.toLowerCase() === id.toLowerCase(),
              )?.snapshot)
            : undefined;
      const old = observed(JSON.parse(change.azure)),
        next = observed(target.nsgId);
      if (old === undefined || next === undefined) return;
      before = old;
      after = next;
    } else {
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
    }
    if ((before?.rules.length ?? 0) + (after?.rules.length ?? 0) > 128) return;
    return compareSubnetPolicies(zone, inventory, before, after).map(
      ({ access, direction, witness: w }) => ({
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
      }),
    );
  } catch {
    return undefined;
  }
}
