import type {
  AdminLayerRule,
  LayerAddress,
  LayerRule,
  NicLayerFacts,
} from "@nsgfw/model";
import { arm, record, type AzureRead } from "./read.js";
import { readNicAssociations } from "./resource-graph.js";

const vnetPath =
  /^\/subscriptions\/[a-f\d-]{36}\/resourceGroups\/[\p{L}\p{N}_.()-]+\/providers\/Microsoft\.Network\/virtualNetworks\/[\w.-]+$/iu;
const nsgPath =
  /^\/subscriptions\/[a-f\d-]{36}\/resourceGroups\/[\p{L}\p{N}_.()-]+\/providers\/Microsoft\.Network\/networkSecurityGroups\/[\w.-]+$/iu;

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

function nsgRules(resource: unknown, nsgId: string) {
  const nsg = record(resource);
  if (str(nsg.id).toLowerCase() !== nsgId) incomplete();
  const p = record(nsg.properties);
  if (p.provisioningState !== "Succeeded") incomplete();
  return sortRules(
    (["securityRules", "defaultSecurityRules"] as const).flatMap((kind) =>
      list(p[kind] ?? (kind === "securityRules" ? [] : undefined)).map(
        (item): LayerRule => {
          const rule = record(item);
          const name = str(rule.name);
          const properties = record(rule.properties);
          const fields = ruleFields(properties);
          if (fields.action === "AlwaysAllow") incomplete();
          return {
            id: nsgId + "/" + kind + "/" + name,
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

export async function readNicNsgs(
  read: AzureRead,
  get: (id: string) => Promise<unknown>,
  subscriptions: readonly string[],
  subnetIds: readonly string[],
) {
  const associations = await readNicAssociations(read, subscriptions);
  const nicsBySubnet = new Map(
    subnetIds.map((id) => [id, [] as typeof associations]),
  );
  for (const nic of associations)
    for (const subnet of nic.subnetIds) nicsBySubnet.get(subnet)?.push(nic);
  const allowed = new Set(subscriptions.map((id) => id.toLowerCase()));
  const rulesByNsg = new Map<string, Promise<LayerRule[]>>();
  const results = new Map<string, NicLayerFacts | null>();
  for (const [subnet, nics] of nicsBySubnet) {
    try {
      const groups = new Map<string, string[]>();
      for (const nic of nics) {
        if (!nic.nsgId) continue;
        const ids = groups.get(nic.nsgId) ?? [];
        ids.push(nic.id);
        groups.set(nic.nsgId, ids);
      }
      const facts: NicLayerFacts = { interfaceCount: nics.length, groups: [] };
      for (const [id, interfaceIds] of groups) {
        if (
          !nsgPath.test(id) ||
          !allowed.has(id.split("/")[2] ?? "") ||
          id.split("/").some((part) => part === "." || part === "..")
        )
          incomplete();
        let rules = rulesByNsg.get(id);
        if (!rules) {
          rules = get(id).then((resource) => nsgRules(resource, id));
          rulesByNsg.set(id, rules);
        }
        facts.groups.push({ id, interfaceIds, rules: await rules });
      }
      results.set(subnet, facts);
    } catch {
      results.set(subnet, null);
    }
  }
  return results;
}
