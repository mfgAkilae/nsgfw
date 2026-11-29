import type {
  AdminLayerRule,
  AvnmApplicability,
  LayerAddress,
  LayerRule,
  NicLayerFacts,
} from "@nsgfw/model";
import { arm, record, type AzureRead } from "./read.js";

const vnetPath =
  /^\/subscriptions\/[a-f\d-]{36}\/resourceGroups\/[\p{L}\p{N}_.()-]+\/providers\/Microsoft\.Network\/virtualNetworks\/[\w.-]+$/iu;
const nsgPath =
  /^\/subscriptions\/[a-f\d-]{36}\/resourceGroups\/[\p{L}\p{N}_.()-]+\/providers\/Microsoft\.Network\/networkSecurityGroups\/[\w.-]+$/iu;
const resourcePrefix = String.raw`/subscriptions/[a-f\d-]{36}/resourcegroups/[\p{L}\p{N}_.()-]+/providers/`;
const nicPath = new RegExp(
  "^" +
    resourcePrefix +
    String.raw`(?:microsoft\.network|microsoft\.compute/virtualmachinescalesets/[\w.-]+/virtualmachines/[\w.-]+)/networkinterfaces/[\w.-]+$`,
  "iu",
);
const endpointPath = new RegExp(
  "^" +
    resourcePrefix +
    String.raw`microsoft\.network/privateendpoints/[\w.-]+$`,
  "iu",
);
const gatewayPath = new RegExp(
  "^" +
    resourcePrefix +
    String.raw`microsoft\.network/applicationgateways/[\w.-]+$`,
  "iu",
);
const exemptTypes = new Set(
  [
    "bastionhosts",
    "azurefirewalls",
    "virtualnetworkgateways",
    "virtualhubs",
    "virtualwans",
    "expressroutegateways",
    "vpngateways",
    "p2svpngateways",
    "routeservers",
  ].map((type) => "microsoft.network/" + type),
);

function incomplete(): never {
  throw new Error("Incomplete security layer.");
}

function str(value: unknown) {
  return typeof value === "string" && value.length ? value : incomplete();
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : incomplete();
}

function values(p: Record<string, unknown>, singular: string, plural: string) {
  return [
    ...(p[singular] == null ? [] : [str(p[singular])]),
    ...list(p[plural] ?? []).map(str),
  ];
}

function ruleFields(
  p: Record<string, unknown>,
): Pick<
  LayerRule,
  | "priority"
  | "action"
  | "direction"
  | "protocol"
  | "sourcePorts"
  | "destinationPorts"
> {
  const { priority, access: action, direction } = p;
  if (
    typeof priority !== "number" ||
    !Number.isSafeInteger(priority) ||
    priority <= 0 ||
    (action !== "Allow" && action !== "Deny" && action !== "AlwaysAllow") ||
    (direction !== "Inbound" && direction !== "Outbound")
  )
    incomplete();
  return {
    priority,
    action,
    direction: direction === "Inbound" ? "inbound" : "outbound",
    protocol: str(p.protocol),
    sourcePorts: values(p, "sourcePortRange", "sourcePortRanges"),
    destinationPorts: values(
      p,
      "destinationPortRange",
      "destinationPortRanges",
    ),
  };
}

function adminAddresses(value: unknown): LayerAddress[] {
  return list(value).map((item) => {
    const p = record(item);
    const value = str(p.addressPrefix);
    switch (p.addressPrefixType) {
      case "IPPrefix":
        return { kind: "prefix", value };
      case "ServiceTag":
        return { kind: "serviceTag", value };
      case "NetworkGroup":
        return { kind: "networkGroup", value };
      default:
        return incomplete();
    }
  });
}

function adminRule(value: unknown): AdminLayerRule {
  const row = record(value);
  const id = str(row.id);
  const owner =
    /^(.*\/providers\/Microsoft\.Network\/networkManagers\/[^/]+)\/securityAdminConfigurations\/[^/]+\/ruleCollections\/[^/]+\/rules\/([^/]+)$/i.exec(
      id,
    );
  if (
    !owner?.[1] ||
    !owner[2] ||
    (row.kind !== "Default" && row.kind !== "Custom")
  )
    return incomplete();
  const p = record(row.properties);
  const groupIds = new Set([
    ...list(row.ruleCollectionAppliesToGroups ?? []).map((g) =>
      str(record(g).networkGroupId),
    ),
    ...list(row.ruleGroups ?? []).map((g) => str(record(g).id)),
  ]);
  return {
    id,
    name: owner[2],
    managerId: owner[1],
    groupIds: [...groupIds],
    defaultRule: row.kind === "Default",
    ...(p.flag != null && { flag: str(p.flag) }),
    ...ruleFields(p),
    sources: adminAddresses(p.sources),
    destinations: adminAddresses(p.destinations),
  };
}

function sortRules<T extends LayerRule>(rules: T[]) {
  if (new Set(rules.map((r) => r.id.toLowerCase())).size !== rules.length)
    incomplete();
  return rules.sort(
    (a, b) => a.priority - b.priority || a.id.localeCompare(b.id),
  );
}

export async function readAvnmRules(read: AzureRead, vnet: string) {
  if (
    !vnetPath.test(vnet) ||
    vnet.split("/").some((part) => part === "." || part === "..")
  )
    incomplete();
  const url = new URL(
    arm +
      vnet +
      "/listNetworkManagerEffectiveSecurityAdminRules?api-version=2026-03-01",
  );
  const rules: AdminLayerRule[] = [];
  const seen = new Set<string>();
  let token: string | undefined;
  do {
    const page = await read(url, token ? { skipToken: token } : {});
    if (page.error || page.nextLink != null) incomplete();
    rules.push(...list(page.value).map(adminRule));
    token =
      page.skipToken == null || page.skipToken === ""
        ? undefined
        : str(page.skipToken);
    if (token) {
      if (seen.has(token) || seen.size >= 1000) incomplete();
      seen.add(token);
    }
  } while (token);
  return sortRules(rules);
}

function nsgAddresses(
  p: Record<string, unknown>,
  side: string,
): LayerAddress[] {
  return [
    ...values(p, side + "AddressPrefix", side + "AddressPrefixes").map(
      (value) => ({ kind: "azure" as const, value }),
    ),
    ...list(p[side + "ApplicationSecurityGroups"] ?? []).map((g) => ({
      kind: "asg" as const,
      value: str(record(g).id),
    })),
  ];
}

function nsgRules(p: Record<string, unknown>, nsgId: string) {
  return sortRules(
    (["securityRules", "defaultSecurityRules"] as const).flatMap((kind) =>
      list(p[kind] ?? (kind === "securityRules" ? [] : undefined)).map(
        (item): LayerRule => {
          const rule = record(item);
          const name = str(rule.name);
          const properties = record(rule.properties);
          const id = nsgId + "/" + kind + "/" + name;
          if (
            !/^[\w.-]+$/.test(name) ||
            (rule.id != null && ref(rule) !== id.toLowerCase()) ||
            (properties.provisioningState != null &&
              properties.provisioningState !== "Succeeded")
          )
            incomplete();
          const fields = ruleFields(properties);
          if (fields.action === "AlwaysAllow") incomplete();
          return {
            id,
            name,
            ...fields,
            defaultRule: kind === "defaultSecurityRules",
            sources: nsgAddresses(properties, "source"),
            destinations: nsgAddresses(properties, "destination"),
          };
        },
      ),
    ),
  );
}

function refs(value: unknown) {
  const ids = list(value).map(ref);
  if (new Set(ids).size !== ids.length) incomplete();
  return ids;
}

function ref(value: unknown) {
  return str(record(value).id).toLowerCase();
}

function allowedId(id: string, subscriptions: ReadonlySet<string>) {
  if (
    !subscriptions.has(id.split("/")[2] ?? "") ||
    id.split("/").some((part) => part === "." || part === "..")
  )
    incomplete();
}

function properties(value: unknown, id: string) {
  const row = record(value);
  if (ref(row) !== id || row.nextLink != null || row.error != null)
    incomplete();
  const p = record(row.properties);
  if (p.provisioningState !== "Succeeded" || p.nextLink != null) incomplete();
  return p;
}

function resourceUrl(id: string) {
  const version = id.includes("/providers/microsoft.compute/")
    ? "2018-10-01"
    : "2026-01-01";
  return new URL(arm + id + "?api-version=" + version);
}

async function nicConfigs(
  read: AzureRead,
  nic: string,
  parent: Record<string, unknown>,
  subnet: string,
) {
  const collection = nic + "/ipconfigurations";
  const observed = new Set<string>();
  const inSubnet = new Set<string>();
  const embedded = list(parent.ipConfigurations).map(record);
  const expected = refs(embedded);
  function accept(config: Record<string, unknown>) {
    const id = ref(config);
    if (
      !id.startsWith(collection + "/") ||
      !/^[\w.-]+$/.test(id.slice(collection.length + 1)) ||
      observed.has(id)
    )
      incomplete();
    const p = record(config.properties);
    if (p.provisioningState !== "Succeeded") incomplete();
    observed.add(id);
    if (ref(p.subnet) === subnet) inSubnet.add(id);
  }
  if (embedded.every((config) => config.properties != null)) {
    for (const config of embedded) accept(config);
    if (!inSubnet.size) incomplete();
    return inSubnet;
  }
  const seen = new Set<string>();
  let url = resourceUrl(collection);
  for (;;) {
    if (seen.has(url.href) || seen.size >= 1000) incomplete();
    seen.add(url.href);
    const page = await read(url);
    if (page.error != null) incomplete();
    for (const value of list(page.value)) accept(record(value));
    if (page.nextLink == null) break;
    const next = new URL(str(page.nextLink), url);
    if (
      next.origin !== arm ||
      next.username ||
      next.password ||
      next.hash ||
      next.pathname.toLowerCase() !== url.pathname.toLowerCase()
    )
      incomplete();
    url = next;
  }
  if (
    expected.length !== observed.size ||
    expected.some((id) => !observed.has(id)) ||
    !inSubnet.size
  )
    incomplete();
  return inSubnet;
}

async function subnetApplicability(
  get: (id: string) => Promise<Record<string, unknown>>,
  subnet: string,
  p: Record<string, unknown>,
): Promise<AvnmApplicability> {
  const links = ["resourceNavigationLinks", "serviceAssociationLinks"].flatMap(
    (key) => list(p[key] ?? []).map((item) => record(record(item).properties)),
  );
  const linkedTypes = links.map((link) =>
    (link.provisioningState == null ||
      link.provisioningState === "Succeeded") &&
    typeof link.linkedResourceType === "string"
      ? link.linkedResourceType.toLowerCase()
      : undefined,
  );
  if (linkedTypes.some((type) => type !== undefined && exemptTypes.has(type)))
    return "exempt";
  let unverifiedService = false;
  const gateways = new Map<string, string[]>();
  for (const id of refs(p.applicationGatewayIPConfigurations ?? [])) {
    const gateway = id.split("/gatewayipconfigurations/")[0];
    if (
      !gateway ||
      !gatewayPath.test(gateway) ||
      !id.startsWith(gateway + "/gatewayipconfigurations/")
    )
      return "unknown";
    const configs = gateways.get(gateway) ?? [];
    configs.push(id);
    gateways.set(gateway, configs);
  }
  for (const [gateway, configs] of gateways) {
    const app = await get(gateway).catch(() => null);
    if (!app) {
      unverifiedService = true;
      continue;
    }
    const hosted = list(app.gatewayIPConfigurations).filter(
      (item) => ref(record(record(item).properties).subnet) === subnet,
    );
    if (configs.some((id) => !hosted.some((item) => ref(item) === id))) {
      unverifiedService = true;
      continue;
    }
    if (app.networkIsolationEnabled === false) return "exempt";
    if (app.networkIsolationEnabled !== true) unverifiedService = true;
  }
  // Private endpoints are individually exempt. A subnet can mix them with
  // workloads to which admin rules still apply.
  if (
    refs(p.privateEndpoints ?? []).length ||
    !Array.isArray(p.ipConfigurations) ||
    unverifiedService ||
    linkedTypes.some(
      (type) =>
        !gateways.size || type !== "microsoft.network/applicationgateways",
    ) ||
    list(p.ipConfigurationProfiles ?? []).length ||
    list(p.delegations ?? []).length
  )
    return "unknown";
  return "applies";
}

export async function readSubnetLayers(
  read: AzureRead,
  subscriptions: readonly string[],
  subnetIds: readonly string[],
) {
  const allowed = new Set(subscriptions.map((id) => id.toLowerCase()));
  const resources = new Map<string, Promise<Record<string, unknown>>>();
  async function get(id: string) {
    allowedId(id, allowed);
    let pending = resources.get(id);
    if (!pending) {
      pending = read(resourceUrl(id)).then((value) => properties(value, id));
      resources.set(id, pending);
    }
    return pending;
  }
  const nic = new Map<string, NicLayerFacts | null>();
  const applicability = new Map<string, AvnmApplicability | null>();
  const bindings = new Map<
    string,
    { nsgId: string | null; prefixes: string[] }
  >();
  for (const subnet of subnetIds) {
    const parent = subnet.slice(0, subnet.lastIndexOf("/subnets/"));
    if (
      !vnetPath.test(parent) ||
      !/^[\w.-]+$/.test(subnet.slice(parent.length + "/subnets/".length))
    )
      continue;
    const p = await get(subnet).catch(() => null);
    if (p) {
      try {
        const prefixes = values(p, "addressPrefix", "addressPrefixes");
        if (prefixes.length)
          bindings.set(subnet, {
            nsgId:
              p.networkSecurityGroup == null
                ? null
                : ref(p.networkSecurityGroup),
            prefixes,
          });
      } catch {
        /* Partial subnet facts cannot support a flow preview. */
      }
    }
    applicability.set(
      subnet,
      p
        ? await subnetApplicability(get, subnet, p).catch(
            () => "unknown" as const,
          )
        : null,
    );
    try {
      if (!p) incomplete();
      // Delegated IP configuration profiles are a separate attachment source.
      // Without a documented NIC enumeration through that source, coverage
      // cannot be established even when the regular IP configuration list is empty.
      if (list(p.ipConfigurationProfiles ?? []).length) incomplete();
      const attached = new Map<string, Set<string>>();
      for (const config of refs(p.ipConfigurations)) {
        const match = /^(.*)\/ipconfigurations\/[\w.-]+$/.exec(config);
        const nicId = match?.[1];
        if (!nicId || !nicPath.test(nicId)) incomplete();
        const configs = attached.get(nicId) ?? new Set<string>();
        configs.add(config);
        attached.set(nicId, configs);
      }
      const endpointByNic = new Map<string, string>();
      for (const id of refs(p.privateEndpoints ?? [])) {
        if (!endpointPath.test(id)) incomplete();
        const endpoint = await get(id);
        if (ref(endpoint.subnet) !== subnet) incomplete();
        const nics = refs(endpoint.networkInterfaces);
        if (!nics.length) incomplete();
        for (const nicId of nics) {
          if (!nicPath.test(nicId) || endpointByNic.has(nicId)) incomplete();
          endpointByNic.set(nicId, id);
          if (!attached.has(nicId)) attached.set(nicId, new Set());
        }
      }
      const groups = new Map<string, NicLayerFacts["groups"][number]>();
      for (const [id, expected] of attached) {
        const iface = await get(id);
        const privateEndpoint =
          iface.privateEndpoint == null
            ? undefined
            : ref(iface.privateEndpoint);
        if (privateEndpoint !== endpointByNic.get(id)) incomplete();
        const actual = await nicConfigs(read, id, iface, subnet);
        if (
          [...expected].some((config) => !actual.has(config)) ||
          (!privateEndpoint && actual.size !== expected.size)
        )
          incomplete();
        if (iface.networkSecurityGroup == null) continue;
        const nsgId = ref(iface.networkSecurityGroup);
        if (!nsgPath.test(nsgId)) incomplete();
        const nsg = await get(nsgId);
        if (
          nsg.networkInterfaces != null &&
          !refs(nsg.networkInterfaces).includes(id)
        )
          incomplete();
        let group = groups.get(nsgId);
        if (!group) {
          group = { id: nsgId, interfaceIds: [], rules: nsgRules(nsg, nsgId) };
          groups.set(nsgId, group);
        }
        group.interfaceIds.push(id);
      }
      nic.set(subnet, {
        interfaceCount: attached.size,
        groups: [...groups.values()],
      });
    } catch {
      nic.set(subnet, null);
    }
  }
  return { nic, applicability, bindings };
}
