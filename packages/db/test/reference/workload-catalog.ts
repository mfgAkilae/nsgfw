// workloadCatalog before issue 222: every interface is matched against every
// Zone. Kept to compare the indexed catalogOf with the original result.
import type { Workload, Zone } from "@nsgfw/model";
import type { ObservedExternalAsg } from "@nsgfw/model/inventory";
import type { CoverageAccess } from "../../src/coverage-access.js";
import type { CatalogEnvironment } from "../../src/managed-asg.js";

const key = (value: string) => value.toLowerCase();
const scope = (id: string) => id.split("/").slice(0, 3).join("/").toLowerCase();
type Candidate = {
  workload: Workload;
  namePattern: string;
  groupId: string;
  zones: string[];
};

export function referenceCatalog(
  rows: readonly CatalogEnvironment[],
  zones: readonly Zone[],
) {
  const candidates = new Map<string, Candidate>();
  const occupied = new Set<string>();
  // An observation made before the reader recorded dual-stack members
  // cannot show that an ASG has none.
  const asgs = new Map<
    string,
    ObservedExternalAsg & { dualStackMemberIds?: string[] }
  >();
  for (const row of rows) {
    const network = row.snapshot;
    const subscriptions = new Set(row.subscriptions);
    for (const asg of network.externalAsgs ?? []) {
      occupied.add(key(asg.id));
      if (subscriptions.has(scope(asg.id)))
        asgs.set(key(asg.id), {
          ...asg,
          ...(network.dualStackAsgMembers && {
            dualStackMemberIds: network.dualStackAsgMembers[asg.id] ?? [],
          }),
        });
    }
    const memberCounts = new Map<string, number>();
    for (const group of network.externalAsgs ?? [])
      for (const m of group.members)
        memberCounts.set(key(m.id), (memberCounts.get(key(m.id)) ?? 0) + 1);
    const nics = new Map(network.networkInterfaces.map((n) => [key(n.id), n]));
    const endpointNics = new Set(
      network.privateEndpoints.flatMap((e) => e.networkInterfaceIds.map(key)),
    );
    const subnetIndex = new Map(network.subnets.map((s) => [key(s.id), s]));
    const vnets = new Map(network.vnets.map((v) => [key(v.id), v]));
    function add(
      id: string,
      name: string,
      kind: Workload["kind"],
      ips: { subnetId: string; address: string }[],
      vmId?: string,
    ) {
      if (!ips.length || !subscriptions.has(scope(id))) return;
      const addresses = ips
        .map((c) => ({ subnetId: key(c.subnetId), address: c.address }))
        .sort(
          (a, b) =>
            a.subnetId.localeCompare(b.subnetId) ||
            a.address.localeCompare(b.address),
        );
      const subnets = addresses.map((c) => subnetIndex.get(c.subnetId));
      const subnet = subnets[0],
        vnet = subnet && vnets.get(key(subnet.vnetId));
      if (
        !subnet ||
        !vnet ||
        subnets.some((s) => !s || key(s.vnetId) !== key(vnet.id)) ||
        !subscriptions.has(scope(vnet.id))
      )
        return;
      const first = addresses[0];
      if (!first) return;
      const existingIpv4Asgs = memberCounts.get(key(id));
      const workload: Workload = {
        id: key(id),
        kind,
        name,
        environmentId: row.id,
        vnetId: key(vnet.id),
        ...(existingIpv4Asgs && { existingIpv4Asgs }),
        addresses: [first, ...addresses.slice(1)],
        ...(vmId && { vmId: key(vmId) }),
      };

      const names: Record<string, string> = {
        vnet: vnet.name,
        region: subnet.region,
        vnetResourceGroup: vnet.id.split("/")[4] ?? "",
        subscriptionName: network.naming?.subscriptions[scope(vnet.id)] ?? "",
      };
      const expand = (s: string) =>
        s.replace(/\{(\w+)\}/g, (token, k: string) => names[k] ?? token);
      const group = expand(row.resource_group_pattern);
      if (
        kind === "nic" &&
        (!group ||
          (row.resource_group_pattern.includes("{subscriptionName}") &&
            !names.subscriptionName))
      )
        return;
      candidates.set(workload.id, {
        workload,
        namePattern: expand(row.asg_pattern),
        groupId: scope(vnet.id) + "/resourceGroups/" + group,
        zones: zones
          .filter((z) => addresses.some((c) => c.subnetId === key(z.subnetId)))
          .map((z) => z.name),
      });
    }
    for (const n of nics.values()) {
      if (
        !n.scaleSet &&
        !n.privateEndpointId &&
        !endpointNics.has(key(n.id)) &&
        !key(n.id).includes("/virtualmachinescalesets/")
      )
        add(n.id, n.name, "nic", n.ipConfigurations, n.vmId);
    }
    for (const e of network.privateEndpoints) {
      const interfaces = e.networkInterfaceIds.map((id) => nics.get(key(id)));
      if (interfaces.every((n) => n !== undefined))
        add(
          e.id,
          e.id.split("/").at(-1) ?? e.id,
          "privateEndpoint",
          interfaces.flatMap((n) => n.ipConfigurations),
        );
    }
  }
  return { candidates, occupied, asgs };
}

/** readableWorkload before issue 222: a find over every Zone per address. */
export function referenceReadableWorkload(
  w: Workload,
  zones: readonly Zone[],
  access: Pick<CoverageAccess, "instance" | "canReadZone">,
) {
  return (
    access.instance ||
    w.addresses.every((c) => {
      const zone = zones.find((z) => key(z.subnetId) === key(c.subnetId));
      return access.canReadZone(
        zone ?? { id: "", environmentId: w.environmentId, vnetId: w.vnetId },
      );
    })
  );
}
