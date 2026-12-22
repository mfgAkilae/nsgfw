import { arm, record, type AzureRead } from "./read.js";

const networkVersion = "2026-03-01";
const guid = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const segment = "[^/?#%\\\\]+";
const subnetPath = new RegExp(
  `^/subscriptions/(${guid})/resourcegroups/(${segment})/providers/microsoft.network/virtualnetworks/(${segment})/subnets/(${segment})$`,
  "i",
);
const workspacePath = new RegExp(
  `^/subscriptions/${guid}/resourcegroups/${segment}/providers/microsoft.operationalinsights/workspaces/${segment}$`,
  "i",
);
const watcherPath = new RegExp(
  `^/subscriptions/${guid}/resourcegroups/${segment}/providers/microsoft.network/networkwatchers/${segment}$`,
  "i",
);

export function requiredString(value: unknown) {
  if (typeof value !== "string" || !value)
    throw new Error("Incomplete flow configuration.");
  return value;
}
function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error("Incomplete flow configuration.");
  return value;
}
export function subnetParts(id: string) {
  const parts = subnetPath.exec(id);
  if (!parts) throw new Error("Invalid Zone subnet.");
  return {
    subscription: requiredString(parts[1]),
    subnet: parts.slice(2).join("/"),
  };
}
export function shortResource(id: string) {
  const p = id.split("/");
  return [p[2], p[4], p.at(-1)].join("/");
}
function resourceUrl(path: string, version = networkVersion) {
  if (
    !path.startsWith("/") ||
    /[%?#\\]/.test(path) ||
    path.split("/").some((s) => s === "." || s === "..")
  )
    throw new Error("Invalid Azure resource path.");
  return new URL(path + "?api-version=" + version, arm);
}
async function list(read: AzureRead, path: string) {
  const values: unknown[] = [];
  let url: URL | undefined = resourceUrl(path);
  const seen = new Set<string>();
  while (url) {
    if (
      url.origin !== arm ||
      url.pathname.toLowerCase() !== path.toLowerCase() ||
      seen.has(url.href) ||
      seen.size === 100
    )
      throw new Error("Invalid flow inventory page.");
    seen.add(url.href);
    const page = await read(url);
    values.push(...array(page.value));
    url = page.nextLink ? new URL(requiredString(page.nextLink)) : undefined;
  }
  return values;
}
// Batch enrichment against the subnet's NIC IDs. Read missing ARG rows from ARM
// because a newly created interface may not be indexed yet.
async function nicSecurityGroups(
  read: AzureRead,
  subscription: string,
  nics: Set<string>,
) {
  const groups = new Map<string, string[]>();
  const ids = [...nics];
  function add(nic: string, nsg: string) {
    if (!nsg) return;
    const group = shortResource(nsg).toLowerCase();
    groups.set(group, [
      ...(groups.get(group) ?? []),
      requiredString(nic.split("/").at(-1)),
    ]);
  }
  for (let offset = 0; offset < ids.length; offset += 100) {
    const batch = ids.slice(offset, offset + 100);
    const missing = new Set(batch);
    if (batch.length > 1) {
      const filter =
        " | where id in~ (" +
        batch.map((id) => JSON.stringify(id)).join(",") +
        ") | project id,nsg=tostring(properties.networkSecurityGroup.id)";
      const response = await read(
        new URL(
          "/providers/Microsoft.ResourceGraph/resources?api-version=2024-04-01",
          arm,
        ),
        {
          subscriptions: [subscription],
          query:
            "Resources" + filter + " | union (ComputeResources" + filter + ")",
          options: { resultFormat: "objectArray", $top: 100 },
        },
      );
      for (const item of array(response.data)) {
        const row = record(item),
          id = requiredString(row.id).toLowerCase();
        if (!missing.delete(id) || typeof row.nsg !== "string")
          throw new Error("Unverified NIC association.");
        add(id, row.nsg);
      }
    }
    for (const id of missing) {
      const nsg = record(
        (await read(resourceUrl(id))).properties,
      ).networkSecurityGroup;
      if (nsg) add(id, requiredString(record(nsg).id));
    }
  }
  return groups;
}
interface Log {
  id: string;
  workspace: string | null;
  interval: number;
  filtered: boolean;
}
export async function flowConfiguration(
  read: AzureRead,
  subnetId: string,
  includeNicGroups = true,
) {
  const { subscription } = subnetParts(subnetId);
  const subnet = subnetId.toLowerCase();
  const vnet = subnet.slice(0, subnet.lastIndexOf("/subnets/"));
  const vnetResource = await read(resourceUrl(vnet));
  const region = requiredString(vnetResource.location).toLowerCase();
  const expected = new Set(
    array(record(vnetResource.properties).flowLogs ?? []).map((log) =>
      requiredString(record(log).id).toLowerCase(),
    ),
  );
  const props = record((await read(resourceUrl(subnet))).properties);
  const nics = new Set<string>();
  let otherAddresses = false;
  for (const config of array(props.ipConfigurations ?? [])) {
    const id = requiredString(record(config).id).toLowerCase();
    // Load balancer frontends and gateways also hold addresses in a subnet.
    // They have no NIC-level flow log, so the subnet or VNet log covers them.
    if (!id.includes("/networkinterfaces/")) {
      otherAddresses = true;
      continue;
    }
    const end = id.lastIndexOf("/ipconfigurations/");
    if (end < 0) throw new Error("Invalid NIC reference.");
    const nic = id.slice(0, end);
    if (
      !nic.startsWith("/subscriptions/" + subscription.toLowerCase() + "/") ||
      /[?#%\\]/.test(nic)
    )
      throw new Error("Invalid NIC reference.");
    nics.add(nic);
  }
  const matches = new Map<string, Log[]>();
  function register(item: unknown, id: string) {
    const log = record(item);
    expected.delete(requiredString(log.id).toLowerCase());
    const detail = record(log.properties);
    const target = requiredString(detail.targetResourceId).toLowerCase();
    if (target !== subnet && target !== vnet && !nics.has(target)) return;
    if (detail.enabled === false) return;
    if (detail.enabled !== true) throw new Error("Incomplete flow-log status.");
    const ta =
      detail.flowAnalyticsConfiguration &&
      record(
        record(detail.flowAnalyticsConfiguration)
          .networkWatcherFlowAnalyticsConfiguration,
      );
    const enabled = ta ? record(ta).enabled : false;
    if (typeof enabled !== "boolean")
      throw new Error("Incomplete Traffic Analytics status.");
    const workspace = enabled
      ? requiredString(record(ta).workspaceResourceId)
      : null;
    if (workspace && !workspacePath.test(workspace))
      throw new Error("Invalid workspace.");
    const interval = enabled
      ? Number(record(ta).trafficAnalyticsInterval ?? 60)
      : 60;
    if (![10, 60].includes(interval))
      throw new Error("Invalid processing interval.");
    const name = requiredString(log.id);
    if (
      !name.toLowerCase().startsWith(id.toLowerCase() + "/flowlogs/") ||
      name.split("/").length !== 11
    )
      throw new Error("Invalid flow-log ID.");
    const p = name.split("/");
    const recordTypes = detail.recordTypes;
    const allRecordTypes =
      recordTypes === undefined ||
      (typeof recordTypes === "string" &&
        [
          ...new Set(
            recordTypes
              .toUpperCase()
              .split(",")
              .map((type) => type.trim()),
          ),
        ]
          .sort()
          .join(",") === "B,C,D,E");
    const entry = {
      id: [p[4], p[8], p[10]].join("/"),
      workspace,
      interval,
      filtered: Boolean(detail.enabledFilteringCriteria) || !allRecordTypes,
    };
    matches.set(target, [...(matches.get(target) ?? []), entry]);
  }
  const watchers = await list(
    read,
    `/subscriptions/${subscription}/providers/Microsoft.Network/networkWatchers`,
  );
  for (const watcher of watchers) {
    if (requiredString(record(watcher).location).toLowerCase() !== region)
      continue;
    const id = requiredString(record(watcher).id);
    if (
      !watcherPath.test(id) ||
      id.split("/")[2]?.toLowerCase() !== subscription.toLowerCase()
    )
      throw new Error("Invalid Network Watcher.");
    for (const item of await list(read, id + "/flowLogs")) register(item, id);
  }
  // A limited watcher listing can omit a log referenced by the VNet.
  // Read that exact resource so a permission failure is distinguishable from no log.
  for (const missing of expected) {
    const parent = missing.slice(0, missing.lastIndexOf("/flowlogs/"));
    if (
      !watcherPath.test(parent) ||
      missing.split("/").length !== 11 ||
      /[?#%\\]/.test(missing)
    )
      throw new Error("Invalid flow-log reference.");
    const log = await read(resourceUrl(missing));
    if (requiredString(log.id).toLowerCase() !== missing)
      throw new Error("Unverified flow-log reference.");
    register(log, parent);
  }
  const base = matches.get(subnet) ?? matches.get(vnet) ?? [];
  const allNicsOverride =
    nics.size > 0 &&
    !otherAddresses &&
    [...nics].every((nic) => matches.has(nic));
  const active = new Set<Log>(allNicsOverride ? [] : base);
  for (const nic of nics)
    for (const log of matches.get(nic) ?? []) active.add(log);
  // FlowLogResourceId and the subscription-qualified subnet constrain every row;
  // NIC overrides may send to another workspace or disable Traffic Analytics.
  const logs = [...active].filter((l) => l.workspace !== null);
  const nicGroups =
    logs.length && includeNicGroups
      ? await nicSecurityGroups(read, subscription, nics)
      : new Map<string, string[]>();
  return {
    logs,
    partial: [...active].some((l) => !l.workspace) || !base.length,
    nicGroups,
  };
}
export async function workspaceCustomerId(read: AzureRead, workspace: string) {
  const value = requiredString(
    record((await read(resourceUrl(workspace, "2023-09-01"))).properties)
      .customerId,
  );
  if (!new RegExp("^" + guid + "$", "i").test(value))
    throw new Error("Invalid workspace customer ID.");
  return value;
}
