import { isIP } from "node:net";
import { subscriptionId } from "@nsgfw/model/environments";
import {
  reservedZoneSubnet,
  excludesZoneDelegation,
  type NetworkObservation,
  type ObservedSubnet,
} from "@nsgfw/model/inventory";
import { arm, record, type AzureRead } from "./read.js";

const networks = "microsoft.network/virtualnetworks";
const asgs = "microsoft.network/applicationsecuritygroups";
const nsgs = "microsoft.network/networksecuritygroups";
const gateways = "microsoft.network/applicationgateways";
const vms = "microsoft.compute/virtualmachines";
const interfaces = "microsoft.network/networkinterfaces";
const scaleSetInterfaces =
  "microsoft.compute/virtualmachinescalesets/virtualmachines/networkinterfaces";
const endpoints = "microsoft.network/privateendpoints";
const subscriptions = "microsoft.resources/subscriptions";
const resourceGroups = subscriptions + "/resourcegroups";
// Include subscription witnesses: an inaccessible subscription can disappear from ARG without an error.
const query = `Resources | where type in~ ('${networks}', '${vms}', '${interfaces}', '${endpoints}', '${nsgs}', '${gateways}', '${asgs}')
| union (ComputeResources | where type =~ '${scaleSetInterfaces}')
| union (ResourceContainers | where type in~ ('${subscriptions}', '${resourceGroups}'))
| project id, name, type, location, properties, managedBy, tags
| order by id asc`;
const graphUrl = new URL(
  "/providers/Microsoft.ResourceGraph/resources?api-version=2024-04-01",
  arm,
);

function incomplete(): never {
  throw new Error("Incomplete network inventory.");
}
function str(value: unknown) {
  return typeof value === "string" && value.length ? value : incomplete();
}
function tagValue(value: unknown) {
  return typeof value === "string" ? value : incomplete();
}
/** The Instance a resource is marked with. An empty value names none. */
function markedOwner(tags: Record<string, unknown>) {
  const owner = Object.entries(tags).find(
    ([name]) => name.toLowerCase() === "nsgfw-managed-by",
  )?.[1];
  return owner === undefined ? undefined : tagValue(owner) || undefined;
}
function bool(value: unknown) {
  return typeof value === "boolean" ? value : incomplete();
}
function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : incomplete();
}
function id(value: unknown) {
  return str(value).toLowerCase();
}
function ref(value: unknown) {
  return id(record(value).id);
}
function prefix(value: unknown) {
  const cidr = str(value);
  const [address, bits, extra] = cidr.split("/");
  const family = address && isIP(address);
  if (
    !family ||
    !bits ||
    extra !== undefined ||
    !/^\d+$/.test(bits) ||
    Number(bits) > (family === 4 ? 32 : 128)
  )
    incomplete();
  return cidr;
}
function prefixes(value: unknown) {
  const result = list(value).map(prefix);
  return result.length ? result : incomplete();
}
function policy(
  value: unknown,
): ObservedSubnet["privateEndpointNetworkPolicies"] {
  switch (value) {
    case "Enabled":
    case "Disabled":
    case "NetworkSecurityGroupEnabled":
    case "RouteTableEnabled":
      return value;
    default:
      return incomplete();
  }
}

async function graphRows(
  read: AzureRead,
  batch: string[],
  rows: Map<string, Record<string, unknown>>,
  graphQuery = query,
) {
  const allowed = new Set(batch);
  const tokens = new Set<string>();
  let token: string | undefined;
  let expected: number | undefined;
  let received = 0;
  do {
    const page = await read(graphUrl, {
      subscriptions: batch,
      query: graphQuery,
      options: {
        resultFormat: "objectArray",
        allowPartialScopes: false,
        $top: 1000,
        ...(token && { $skipToken: token }),
      },
    });
    const data = list(page.data);
    const total = page.totalRecords;
    if (
      page.error ||
      typeof total !== "number" ||
      !Number.isSafeInteger(total) ||
      total < 0 ||
      (expected !== undefined && expected !== total) ||
      data.length !== page.count ||
      ![true, false, "true", "false"].includes(
        page.resultTruncated as boolean | string,
      )
    )
      incomplete();
    expected = total;
    for (const item of data) {
      const row = record(item);
      const key = id(row.id);
      const parts = key.split("/");
      if (
        parts[0] !== "" ||
        parts[1] !== "subscriptions" ||
        !allowed.has(parts[2] ?? "") ||
        rows.has(key)
      )
        incomplete();
      rows.set(key, row);
    }
    received += data.length;
    token = page.$skipToken == null ? undefined : str(page.$skipToken);
    if (token) {
      if (
        !data.length ||
        received >= total ||
        tokens.has(token) ||
        tokens.size >= 1000
      )
        incomplete();
      tokens.add(token);
    } else if (received !== total || String(page.resultTruncated) !== "false")
      incomplete();
  } while (token);
  for (const sub of batch)
    if (id(rows.get("/subscriptions/" + sub)?.type) !== subscriptions)
      incomplete();
}

export async function readRecoveryResources(
  read: AzureRead,
  subscriptions: string[],
) {
  const rows = new Map<string, Record<string, unknown>>();
  const resources = `Resources | where type in~ ('microsoft.network/networksecuritygroups','microsoft.network/applicationsecuritygroups')
    | union (ResourceContainers | where type =~ 'microsoft.resources/subscriptions')
    | project id,type,tags,properties,location | order by id asc`;
  for (let index = 0; index < subscriptions.length; index += 100)
    await graphRows(
      read,
      subscriptions.slice(index, index + 100),
      rows,
      resources,
    );
  return [...rows.values()].filter(
    (r) => id(r.type) !== "microsoft.resources/subscriptions",
  );
}

export async function readNetworkInventory(
  read: AzureRead,
  subscriptionIds: readonly string[],
  toolSubnetIds: readonly string[],
): Promise<NetworkObservation> {
  const rows = new Map<string, Record<string, unknown>>();
  for (let i = 0; i < subscriptionIds.length; i += 200)
    await graphRows(
      read,
      subscriptionIds
        .slice(i, i + 200)
        .map((value) => subscriptionId.parse(value)),
      rows,
    );

  const naming: NonNullable<NetworkObservation["naming"]> = {
    subscriptions: {},
    resourceGroups: [],
    nsgIds: [],
  };
  const result: NetworkObservation = {
    naming,
    externalAsgs: [],
    dualStackAsgMembers: {},
    nsgs: [],
    vnets: [],
    subnets: [],
    workloadCatalogComplete: true,
    networkInterfaces: [],
    privateEndpoints: [],
    privateEndpointSubnetIds: [],
  };
  const own = new Set(toolSubnetIds.map(id));
  const subnets = new Map<string, ObservedSubnet>();
  const ipv4Membership = new Map<string, Set<string>>();
  const ipv6Membership = new Map<string, Set<string>>();
  const asgMembers = new Map<string, Set<string>>();
  const endpointAsgs = new Map<string, string[]>();
  const observedSubscriptions = new Set(subscriptionIds.map(id));
  function memberships(value: unknown) {
    return list(value ?? []).map((entry) => {
      const asgId = ref(entry);
      const group = rows.get(asgId);
      if (
        observedSubscriptions.has(asgId.split("/")[2] ?? "") &&
        (!group || id(group.type) !== asgs)
      )
        incomplete();
      return asgId;
    });
  }
  function addMember(
    asgId: string,
    nicId: string,
    address: string,
    ipv4: boolean,
  ) {
    const addresses = asgMembers.get(asgId) ?? new Set<string>();
    addresses.add(address);
    asgMembers.set(asgId, addresses);
    const membership = ipv4 ? ipv4Membership : ipv6Membership;
    const nicIds = membership.get(asgId) ?? new Set<string>();
    nicIds.add(nicId);
    membership.set(asgId, nicIds);
  }
  const nicAssociations = new Map<string, string>();
  const subnetAssociations = new Map<string, string>();
  const declaredEndpoints = new Map<string, string>();
  for (const [key, row] of rows) {
    const type = id(row.type);
    if (type === gateways) continue; // Read the SKU when processing its subnet's back-reference.
    if (type === resourceGroups) {
      naming.resourceGroups.push(str(row.id));
      continue;
    }
    if (type === subscriptions) {
      if (typeof row.name === "string") naming.subscriptions[key] = row.name;
      continue;
    }
    if (type === asgs) {
      if (
        !/^\/subscriptions\/[0-9a-f-]{36}\/resourcegroups\/[^/]+\/providers\/microsoft\.network\/applicationsecuritygroups\/[^/]+$/.test(
          key,
        )
      )
        incomplete();
      const owner = markedOwner(record(row.tags ?? {}));
      result.externalAsgs?.push({
        id: key,
        ...(owner && { owner }),
        members: [],
        ipv6OnlyMemberIds: [],
      });
      continue;
    }
    if (type === nsgs) {
      naming.nsgIds.push(key);
      const properties = record(row.properties ?? {});
      const tags = record(row.tags ?? {});
      const subnetIds = list(properties.subnets ?? []).map(ref);
      for (const subnetId of subnetIds) {
        const known = subnetAssociations.get(subnetId);
        if (known && known !== key) incomplete();
        subnetAssociations.set(subnetId, key);
      }
      const owner = markedOwner(tags);
      const markers = Object.entries(tags).filter(([key]) =>
        ["nsgfw-zone", "nsgfw-managed-by", "nsgfw-version"].includes(
          key.toLowerCase(),
        ),
      );
      if (Array.isArray(properties.securityRules)) {
        const snapshot = {
          ...(markers.length && {
            recoveryMarkers: Object.fromEntries(
              markers.map(([key, value]) => [
                key.toLowerCase(),
                tagValue(value),
              ]),
            ),
          }),
          id: str(row.id),
          name: str(row.name),
          subnetIds,
          nicIds: list(properties.networkInterfaces ?? []).map(ref),
          rules: properties.securityRules.map((value: unknown) => {
            const rule = record(value);
            return {
              id: str(rule.id),
              name: str(rule.name),
              properties: record(rule.properties),
            };
          }),
        };
        if (owner) (result.managedNsgs ??= []).push({ owner, snapshot });
        else result.nsgs?.push(snapshot);
      }
      continue;
    }
    const props = record(row.properties);
    const name = str(row.name);
    switch (type) {
      case networks: {
        const region = str(row.location);
        const peerings = list(props.virtualNetworkPeerings).map((item) => {
          const p = record(record(item).properties);
          return {
            remoteVnetId: ref(p.remoteVirtualNetwork),
            connected: str(p.peeringState).toLowerCase() === "connected",
            allowVirtualNetworkAccess: bool(p.allowVirtualNetworkAccess),
            coversWholeVnet:
              (p.peerCompleteVnets === undefined ||
                bool(p.peerCompleteVnets)) &&
              !list(p.localSubnetNames ?? []).length &&
              !list(p.remoteSubnetNames ?? []).length &&
              (p.enableOnlyIPv6Peering === undefined ||
                !bool(p.enableOnlyIPv6Peering)),
          };
        });
        result.vnets.push({
          id: key,
          name,
          region,
          dnsServers: list(
            props.dhcpOptions
              ? (record(props.dhcpOptions).dnsServers ?? [])
              : [],
          ).map((ip) =>
            typeof ip === "string" && isIP(ip) ? ip : incomplete(),
          ),
          addressSpaces: prefixes(record(props.addressSpace).addressPrefixes),
          peerings,
        });
        for (const item of list(props.subnets)) {
          const raw = record(item);
          const subnetId = id(raw.id);
          const subnetName = str(raw.name);
          if (
            subnetId !== key + "/subnets/" + subnetName.toLowerCase() ||
            subnets.has(subnetId)
          )
            incomplete();
          const p = record(raw.properties);
          const subnet: ObservedSubnet = {
            id: subnetId,
            name: subnetName,
            vnetId: key,
            region,
            prefixes: prefixes(p.addressPrefixes ?? [p.addressPrefix]),
            nsgId:
              p.networkSecurityGroup == null
                ? null
                : ref(p.networkSecurityGroup),
            privateEndpointNetworkPolicies: policy(
              p.privateEndpointNetworkPolicies,
            ),
            privateEndpointIps: [],
            asgUnsupported: false,
            reasons: [],
          };
          for (const config of list(
            p.applicationGatewayIPConfigurations ?? [],
          )) {
            (subnet.applicationGatewayIPConfigurationIds ??= []).push(
              ref(config),
            );
            const gatewayId =
              ref(config).split("/gatewayipconfigurations/")[0] ?? "";
            const gateway = rows.get(gatewayId);
            const sku = gateway?.properties && record(gateway.properties).sku;
            const tierValue = sku && record(sku).tier;
            const tier =
              typeof tierValue === "string" ? tierValue.toLowerCase() : "";
            if (tier === "standard_v2" || tier === "waf_v2")
              subnet.applicationGatewayV2 = true;
            else if (tier !== "standard" && tier !== "waf")
              subnet.reasons.push({
                code: "unknownGatewaySku",
                evidence: gatewayId,
              });
          }
          if (reservedZoneSubnet(subnetName))
            subnet.reasons.push({
              code: "reservedSubnet",
              evidence: subnetName,
            });
          for (const delegation of list(p.delegations ?? [])) {
            const service = str(
              record(record(delegation).properties).serviceName,
            );
            if (
              service.toLowerCase() ===
              "microsoft.dbforpostgresql/flexibleservers"
            )
              subnet.asgUnsupported = true;
            if (excludesZoneDelegation(service))
              subnet.reasons.push({
                code: "serviceDelegation",
                evidence: service,
              });
          }
          if (own.has(subnetId))
            subnet.reasons.push({ code: "toolSubnet", evidence: subnetId });
          for (const endpoint of list(p.privateEndpoints ?? [])) {
            const endpointId = ref(endpoint);
            if (declaredEndpoints.has(endpointId)) incomplete();
            declaredEndpoints.set(endpointId, subnetId);
          }
          result.subnets.push(subnet);
          subnets.set(subnetId, subnet);
        }
        break;
      }
      case vms:
        break;
      case endpoints: {
        const networkInterfaceIds = list(props.networkInterfaces).map(ref);
        if (!networkInterfaceIds.length) incomplete();
        endpointAsgs.set(key, memberships(props.applicationSecurityGroups));
        result.privateEndpoints.push({
          id: key,
          subnetId: ref(props.subnet),
          networkInterfaceIds,
        });
        break;
      }
      case interfaces:
      case scaleSetInterfaces: {
        if (props.networkSecurityGroup != null)
          nicAssociations.set(key, ref(props.networkSecurityGroup));
        const ipConfigurations = list(props.ipConfigurations).map((item) => {
          const config = record(record(item).properties);
          const address = str(config.privateIPAddress);
          if (!isIP(address)) incomplete();
          for (const asgId of memberships(config.applicationSecurityGroups))
            addMember(asgId, key, address, isIP(address) === 4);
          return { subnetId: ref(config.subnet), address };
        });
        if (!ipConfigurations.length) incomplete();
        const vmId =
          props.virtualMachine == null ? undefined : ref(props.virtualMachine);
        const vm = vmId && rows.get(vmId);
        // Flexible VMSS NICs have ordinary Microsoft.Network resource IDs.
        const scaleSet =
          type === scaleSetInterfaces ||
          (vmId && !vm) ||
          vmId?.includes("/virtualmachinescalesets/") ||
          (vm && record(vm.properties ?? {}).virtualMachineScaleSet != null);
        result.networkInterfaces.push({
          ...(vmId && { vmId }),
          ...(scaleSet && { scaleSet: true as const }),
          id: key,
          name,
          ipForwarding: bool(props.enableIPForwarding),
          privateEndpointId:
            props.privateEndpoint == null ? null : ref(props.privateEndpoint),
          ipConfigurations,
        });
        break;
      }
      default:
        incomplete();
    }
  }
  // ARG can return only one side of an association. Include either witness.
  const snapshots = new Map(
    [
      ...(result.nsgs ?? []),
      ...(result.managedNsgs ?? []).map((n) => n.snapshot),
    ].map((n) => [id(n.id), n]),
  );
  for (const subnet of subnets.values()) {
    const inverse = subnetAssociations.get(subnet.id);
    if (inverse && subnet.nsgId && inverse !== subnet.nsgId) incomplete();
    subnet.nsgId ??= inverse ?? null;
    if (subnet.nsgId) {
      const group = subnet.nsgId.split("/providers/")[0] ?? incomplete();
      const rg = rows.get(group);
      if (!rg || id(rg.type) !== resourceGroups) incomplete();
      if (
        rg.managedBy &&
        /\/providers\/microsoft\.containerservice\/managedclusters\/[^/]+$/i.test(
          str(rg.managedBy),
        )
      )
        subnet.reasons.push({ code: "aksManagedNsg", evidence: group });
    }
    const nsg = subnet.nsgId && snapshots.get(subnet.nsgId);
    if (nsg && !nsg.subnetIds.includes(subnet.id))
      nsg.subnetIds.push(subnet.id);
  }
  for (const [nicId, nsgId] of nicAssociations) {
    const nsg = snapshots.get(nsgId);
    if (nsg && !nsg.nicIds.includes(nicId)) nsg.nicIds.push(nicId);
  }
  const nics = new Map(result.networkInterfaces.map((n) => [n.id, n]));
  const claimedNics = new Set<string>();
  const endpointSubnets = new Set<string>();
  for (const pe of result.privateEndpoints) {
    const subnet = subnets.get(pe.subnetId) ?? incomplete();
    if (
      declaredEndpoints.has(pe.id) &&
      declaredEndpoints.get(pe.id) !== subnet.id
    )
      incomplete();
    declaredEndpoints.delete(pe.id);
    endpointSubnets.add(subnet.id);
    const endpointNics = pe.networkInterfaceIds.map(
      (id) => nics.get(id) ?? incomplete(),
    );
    const hasIpv4 = endpointNics.some((nic) =>
      nic.ipConfigurations.some(({ address }) => isIP(address) === 4),
    );
    for (const nic of endpointNics) {
      const nicId = nic.id;
      if (
        claimedNics.has(nicId) ||
        (nic.privateEndpointId && nic.privateEndpointId !== pe.id)
      )
        incomplete();
      claimedNics.add(nicId);
      for (const config of nic.ipConfigurations) {
        if (config.subnetId !== subnet.id) incomplete();
        subnet.privateEndpointIps.push(config.address);
        for (const asgId of endpointAsgs.get(pe.id) ?? [])
          addMember(asgId, nicId, config.address, hasIpv4);
      }
    }
  }
  if (declaredEndpoints.size) incomplete();
  for (const nic of result.networkInterfaces) {
    if (nic.privateEndpointId && !claimedNics.has(nic.id)) incomplete();
    for (const subnetId of new Set(
      nic.ipConfigurations.map((c) => c.subnetId),
    )) {
      const subnet = subnets.get(subnetId) ?? incomplete();
      if (nic.ipForwarding)
        subnet.reasons.push({ code: "forwardingNic", evidence: nic.id });
    }
  }
  result.privateEndpointSubnetIds = [...endpointSubnets].sort();
  for (const nsg of snapshots.values()) {
    for (const { properties } of nsg.rules) {
      for (const side of ["source", "destination"])
        for (const key of memberships(
          properties[side + "ApplicationSecurityGroups"],
        )) {
          (nsg.asgMembers ??= {})[key] = [
            ...(asgMembers.get(key) ?? []),
          ].sort();
        }
    }
    nsg.subnetIds.sort();
    nsg.nicIds.sort();
    nsg.rules.sort((a, b) => a.id.localeCompare(b.id));
  }
  for (const nsg of snapshots.values()) {
    const ipv6Only = Object.keys(nsg.asgMembers ?? {}).filter((id) =>
      [...(ipv6Membership.get(id) ?? [])].some(
        (nic) => !ipv4Membership.get(id)?.has(nic),
      ),
    );
    if (ipv6Only.length) nsg.ipv6OnlyAsgIds = ipv6Only.sort();
  }
  for (const asg of result.externalAsgs ?? []) {
    const included = ipv4Membership.get(asg.id) ?? new Set<string>();
    asg.members = [...included].sort().map((id) => ({
      id,
      ...(claimedNics.has(id) && { privateEndpoint: true as const }),
      addresses: (nics.get(id) ?? incomplete()).ipConfigurations,
    }));
    asg.ipv6OnlyMemberIds = [...(ipv6Membership.get(asg.id) ?? [])]
      .filter((id) => !included.has(id))
      .sort();
    const dualStack = [...(ipv6Membership.get(asg.id) ?? [])]
      .filter((id) => included.has(id))
      .sort();
    if (dualStack.length)
      (result.dualStackAsgMembers ??= {})[asg.id] = dualStack;
  }
  return result;
}
