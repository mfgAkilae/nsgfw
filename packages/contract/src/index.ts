import { armSecurityRules, type ManagedNsg } from "@nsgfw/engine";

interface ManagedResource {
  location: string;
  /** Last Version that changed this resource, also for a partially deployed step. */
  contentVersion: number;
  importExisting?: boolean;
}
export interface RootTarget {
  /** Repository-relative root module directory. Use "." for the repository root. */
  root: string;
  nsgs: readonly (ManagedResource & {
    policy: ManagedNsg;
    flushConnection: boolean;
  })[];
  subnetAssociations: readonly { subnetId: string; managedNsgId: string }[];
  asgs: readonly (ManagedResource & { id: string })[];
  asgMemberships: readonly {
    networkInterfaceId: string;
    asgId: string;
    importExisting?: boolean;
  }[];
}
export interface ContractTarget {
  instanceId: string;
  engineVersion: string;
  revision: string;
  roots: readonly RootTarget[];
}

// ARM IDs compare case-insensitively. Preserve the resource name supplied by
// the operator, and spell structural segments as required by azurerm's parsers.
function resource(
  id: string,
  kind:
    | "networkSecurityGroups"
    | "applicationSecurityGroups"
    | "networkInterfaces"
    | "virtualNetworks/subnets",
) {
  const parts = id.split("/");
  const subnet = kind === "virtualNetworks/subnets";
  if (
    parts.length !== (subnet ? 11 : 9) ||
    parts[0] !== "" ||
    parts.some((s, i) => i > 0 && (!s || /[?#|\\]/.test(s))) ||
    parts[1]?.toLowerCase() !== "subscriptions" ||
    parts[3]?.toLowerCase() !== "resourcegroups" ||
    parts[5]?.toLowerCase() !== "providers" ||
    parts[6]?.toLowerCase() !== "microsoft.network" ||
    parts[7]?.toLowerCase() !==
      (subnet ? "virtualnetworks" : kind.toLowerCase()) ||
    (subnet && parts[9]?.toLowerCase() !== "subnets")
  )
    throw new Error("Expected " + kind + " ARM resource ID: " + id);
  const resourceGroupName = parts[4] as string;
  const resourceGroupId =
    "/subscriptions/" +
    String(parts[2]) +
    "/resourceGroups/" +
    resourceGroupName;
  const parent = resourceGroupId + "/providers/Microsoft.Network/";
  const vnetId = parent + "virtualNetworks/" + String(parts[8]);
  const canonical = subnet
    ? vnetId + "/subnets/" + String(parts[10])
    : parent + kind + "/" + String(parts[8]);
  return {
    id: canonical,
    key: canonical.toLowerCase(),
    name: parts.at(-1) as string,
    resourceGroupName,
    resourceGroupId,
    vnetId,
  };
}

function sorted<T>(pairs: Iterable<readonly [string, T]>): Record<string, T> {
  const entries = [...pairs].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return Object.fromEntries(entries);
}
function tags(instance: string, version: number, zoneId?: string) {
  if (!Number.isSafeInteger(version) || version < 0)
    throw new Error("Invalid resource content Version");
  return {
    "nsgfw-managed-by": instance,
    "nsgfw-version": String(version),
    ...(zoneId !== undefined && { "nsgfw-zone": zoneId }),
  };
}
export function renderDataContracts(target: ContractTarget) {
  if (!target.instanceId || !target.engineVersion || !target.revision)
    throw new Error("Missing Data contract identity");
  const owners = new Set<string>();
  function own(key: string) {
    if (owners.has(key))
      throw new Error("Duplicate Data contract target: " + key);
    owners.add(key);
  }
  const files = new Map<string, string>();
  for (const root of target.roots) {
    if (
      root.root !== "." &&
      (/[\\:]/.test(root.root) ||
        Array.from(root.root).some((char) => char.charCodeAt(0) < 32) ||
        root.root.split("/").some((s) => s === "" || s === "." || s === ".."))
    )
      throw new Error("Invalid Terraform root: " + root.root);
    const path =
      (root.root === "." ? "" : root.root + "/") + "nsgfw.contract.json";
    if (files.has(path))
      throw new Error("Duplicate Terraform root: " + root.root);
    const nsgImports = new Map<string, string>(),
      asgImports = new Map<string, string>(),
      memberImports = new Map<string, string>();
    const nsgs = sorted(
      root.nsgs.map(
        ({
          policy,
          location,
          contentVersion,
          flushConnection,
          importExisting,
        }) => {
          const n = resource(policy.managedNsgId, "networkSecurityGroups");
          own(n.key);
          if (importExisting) nsgImports.set(n.key, n.id);
          return [
            n.key,
            {
              name: n.name,
              resourceGroupId: n.resourceGroupId,
              location,
              flushConnection,
              tags: tags(target.instanceId, contentVersion, policy.zoneId),
              securityRules: armSecurityRules(policy),
            },
          ] as const;
        },
      ),
    );
    const asgs = sorted(
      root.asgs.map((a) => {
        const n = resource(a.id, "applicationSecurityGroups");
        own(n.key);
        if (a.importExisting) asgImports.set(n.key, n.id);
        return [
          n.key,
          {
            name: n.name,
            resourceGroupId: n.resourceGroupId,
            resourceGroupName: n.resourceGroupName,
            location: a.location,
            tags: tags(target.instanceId, a.contentVersion),
          },
        ] as const;
      }),
    );
    const subnetAssociations = sorted(
      root.subnetAssociations.map((s) => {
        const subnet = resource(s.subnetId, "virtualNetworks/subnets"),
          nsg = resource(s.managedNsgId, "networkSecurityGroups");
        own(subnet.key);
        if (!Object.hasOwn(nsgs, nsg.key))
          throw new Error("NSG is missing in this Terraform root: " + nsg.id);
        return [
          subnet.key,
          { subnetId: subnet.id, vnetId: subnet.vnetId, nsgKey: nsg.key },
        ] as const;
      }),
    );
    const asgMemberships = sorted(
      root.asgMemberships.map((m) => {
        const nic = resource(m.networkInterfaceId, "networkInterfaces"),
          asg = resource(m.asgId, "applicationSecurityGroups");
        if (!Object.hasOwn(asgs, asg.key))
          throw new Error(
            "Managed ASG is missing in this Terraform root: " + asg.id,
          );
        const key = nic.key + "|" + asg.key;
        own(key);
        if (m.importExisting) memberImports.set(key, nic.id + "|" + asg.id);
        return [key, { networkInterfaceId: nic.id, asgKey: asg.key }] as const;
      }),
    );
    const data = {
      contractVersion: 1,
      revision: target.revision,
      engineVersion: target.engineVersion,
      nsgs,
      subnetAssociations,
      asgs,
      asgMemberships,
      imports: {
        nsgs: sorted(nsgImports),
        asgs: sorted(asgImports),
        asgMemberships: sorted(memberImports),
      },
    };
    files.set(path, JSON.stringify(data, null, 2) + "\n");
  }
  return sorted(files);
}
