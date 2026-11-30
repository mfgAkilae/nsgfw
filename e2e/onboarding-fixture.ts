import type { NetworkObservation } from "../packages/model/dist/inventory.js";

export const group =
  "/subscriptions/aaa00000-0000-4000-8000-000000000002/resourceGroups/Networks";
export const vnetId =
  group.toLowerCase() + "/providers/microsoft.network/virtualnetworks/spoke";
export function onboardingFixture(): NetworkObservation {
  return {
    externalAsgs: [],
    naming: {
      subscriptions: {
        [group.split("/").slice(0, 3).join("/")]: "Development",
      },
      resourceGroups: [group],
      nsgIds: [],
    },
    vnets: [
      {
        id: vnetId,
        name: "Spoke",
        region: "eastus",
        addressSpaces: ["10.26.0.0/16", "fd00:26::/48"],
        peerings: [],
        dnsServers: ["10.26.0.4", "10.26.0.5"],
      },
    ],
    subnets: ["blue", "green", "dual"].map((name, i) => ({
      id: vnetId + "/subnets/" + name,
      name,
      vnetId,
      region: "eastus",
      prefixes: [
        "10.26." + String(i + 2) + ".0/24",
        ...(name === "dual" ? ["fd00:26:0:4::/64"] : []),
      ],
      privateEndpointNetworkPolicies: "Enabled",
      privateEndpointIps: [],
      reasons: [],
      nsgId: null,
    })),
    networkInterfaces: [],
    privateEndpoints: [],
    privateEndpointSubnetIds: [],
  };
}

/** One exclusively attached NSG and one shared with a NIC. */
export function importFixture() {
  const observation = onboardingFixture();
  const template = observation.subnets[0];
  if (!template || !observation.naming)
    throw new Error("Missing onboarding fixture");
  const legacyGroup = group.replace("/Networks", "/Legacy");
  observation.naming.resourceGroups.push(legacyGroup);
  const nsgs: NonNullable<NetworkObservation["nsgs"]> = [];
  for (const [i, name] of ["adopt", "swap"].entries()) {
    const subnetId = vnetId + "/subnets/" + name;
    const nsgName = "Legacy-" + name;
    const id =
      (i ? group : legacyGroup) +
      "/providers/Microsoft.Network/networkSecurityGroups/" +
      nsgName;
    const rule = (name: string, priority: number, sourcePortRange: string) => ({
      id: id + "/securityRules/" + name,
      name,
      properties: {
        priority,
        sourcePortRange,
        protocol: "Tcp",
        direction: "Inbound",
        access: "Allow",
        sourceAddressPrefix: "198.51.100.0/24",
        destinationAddressPrefix: "*",
        destinationPortRange: priority === 200 ? "443" : "8443",
      },
    });
    const deny = rule("Other-Web-Ports", 300, "*");
    deny.properties.access = "Deny";
    deny.properties.destinationPortRange = "*";
    nsgs.push({
      id,
      name: nsgName,
      subnetIds: [subnetId],
      nicIds: i
        ? [group + "/providers/Microsoft.Network/networkInterfaces/peer"]
        : [],
      rules: [
        rule("Allow-Web", 200, "*"),
        ...(i ? [rule("Legacy-Source-Port", 210, "1024")] : [deny]),
      ],
    });
    observation.subnets.push({
      ...template,
      id: subnetId,
      name,
      prefixes: ["10.26." + String(10 + i) + ".0/24"],
      nsgId: id,
    });
  }
  observation.nsgs = nsgs;
  observation.naming.nsgIds = nsgs.map((n) => n.id);
  return observation;
}

export const repositoryWriterFixture: import("../packages/model/dist/index.js").ReadRepositoryWriters =
  (target) =>
    Promise.resolve({
      source: "repository",
      status: "complete",
      findings: [
        {
          resourceId: target.nsgId ?? target.subnetId,
          value: "network/legacy.tf",
          operation: "terraform configuration",
        },
      ],
    });

export function writerFixture(
  version: number,
): import("../packages/model/dist/index.js").ReadWriterEvidence {
  return (target) =>
    Promise.resolve([
      { source: "markers", status: "complete", findings: [] },
      {
        source: "resourceChanges",
        status: "unknown",
        findings: [],
      },
      {
        source: "activityLog",
        status: "complete",
        findings: [
          {
            resourceId: target.subnetId,
            value: "bicep-pipeline-" + String(version),
            operation: "Microsoft.Network/virtualNetworks/write",
            at: "2026-11-26T01:00:00.000Z",
            recordId: "event-" + String(version),
          },
        ],
      },
    ]);
}

export function addWorkloads(
  snapshot: NetworkObservation,
  subnetId: string,
  endpointSubnet: string,
) {
  snapshot.workloadCatalogComplete = true;
  snapshot.externalAsgs ??= [];
  const resource = subnetId.toLowerCase().split("/virtualnetworks/")[0];
  if (!resource) throw new Error("Missing VNet resource group");
  const vmId =
    resource.replace(/microsoft.network$/i, "microsoft.compute") +
    "/virtualmachines/web-vm";
  const endpointId = resource + "/privateendpoints/private-db";
  for (const [name, ip] of [
    ["web-primary", "10.26.2.10"],
    ["web-second", "10.26.2.11"],
    ["endpoint-interface", "10.26.3.4"],
    ["scale-set-node", "10.26.2.12"],
  ] as const) {
    const pe = name === "endpoint-interface";
    const nic = {
      id: resource + "/networkinterfaces/" + name,
      name,
      ipForwarding: false,
      privateEndpointId: null,
      ...(name.startsWith("web") && { vmId }),
      ...(name === "scale-set-node" && { scaleSet: true as const }),
      ipConfigurations: [
        { subnetId: pe ? endpointSubnet : subnetId, address: ip },
      ],
    };
    snapshot.networkInterfaces.push(nic);
    if (pe)
      snapshot.privateEndpoints.push({
        id: endpointId,
        subnetId: endpointSubnet,
        networkInterfaceIds: [nic.id],
      });
  }
  if (!snapshot.privateEndpointSubnetIds.includes(endpointSubnet))
    snapshot.privateEndpointSubnetIds.push(endpointSubnet);
}

export function addHubWorkload(snapshot: NetworkObservation) {
  const network = group.toLowerCase() + "/providers/microsoft.network";
  const hub = network + "/virtualnetworks/hub";
  const subnetId = hub + "/subnets/payments";
  snapshot.vnets.push({
    id: hub,
    name: "Hub",
    region: "eastus",
    addressSpaces: ["10.27.0.0/16"],
    peerings: [],
    dnsServers: [],
  });
  snapshot.subnets.push({
    id: subnetId,
    name: "payments",
    vnetId: hub,
    region: "eastus",
    prefixes: ["10.27.1.0/24"],
    privateEndpointNetworkPolicies: "Enabled",
    privateEndpointIps: [],
    reasons: [],
    nsgId: null,
  });
  snapshot.networkInterfaces.push({
    id: network + "/networkinterfaces/payments-worker",
    name: "payments-worker",
    ipForwarding: false,
    privateEndpointId: null,
    ipConfigurations: [{ subnetId, address: "10.27.1.10" }],
  });
}
