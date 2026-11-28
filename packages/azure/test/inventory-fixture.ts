import { randomUUID } from "node:crypto";
import { createHttpHeaders, type HttpClient } from "@azure/core-rest-pipeline";

export const fakeCredential = {
  getToken: () =>
    Promise.resolve({
      token: "fixture",
      expiresOnTimestamp: Date.now() + 3600000,
    }),
};
export function estate(sub: string) {
  const scope = "/subscriptions/" + sub,
    group = scope + "/resourceGroups/networks",
    aksGroup = scope + "/resourceGroups/node-resources",
    provider = group + "/providers/Microsoft.Network",
    vnet = provider + "/virtualNetworks/fixture",
    pe = provider + "/privateEndpoints/storage",
    nic = provider + "/networkInterfaces/storage-link",
    router = provider + "/networkInterfaces/router",
    workload = vnet + "/subnets/workload",
    own = vnet + "/subnets/hosting";
  function subnet(
    name: string,
    n: number,
    extra: Record<string, unknown> = {},
  ) {
    return {
      id: vnet + "/subnets/" + name,
      name,
      properties: {
        addressPrefix: `10.42.${String(n)}.0/24`,
        privateEndpointNetworkPolicies: "Disabled",
        ...extra,
      },
    };
  }
  const delegated = (serviceName: string) => ({
    delegations: [{ properties: { serviceName } }],
  });
  const subnets = [
    subnet("workload", 1, { privateEndpoints: [{ id: pe }] }),
    subnet("hosting", 2),
    subnet("GatewaySubnet", 3),
    subnet("RouteServerSubnet", 4),
    subnet("AzureFirewallSubnet", 5),
    subnet("forwarders", 6),
    subnet("sql", 7, delegated("Microsoft.Sql/managedInstances")),
    subnet("analytics", 8, delegated("Microsoft.Databricks/workspaces")),
    subnet("nodes", 9, {
      networkSecurityGroup: {
        id:
          aksGroup +
          "/providers/Microsoft.Network/networkSecurityGroups/cluster",
      },
    }),
    subnet("AzureBastionSubnet", 10, {
      privateEndpointNetworkPolicies: "Enabled",
    }),
    subnet("apps", 11, delegated("Microsoft.Web/serverFarms")),
  ];
  const ipConfig = (subnetId: string, address: string) => ({
    properties: { subnet: { id: subnetId }, privateIPAddress: address },
  });
  const rows: Record<string, unknown>[] = [
    {
      id: scope,
      name: "Development",
      type: "microsoft.resources/subscriptions",
    },
    { id: group, type: "microsoft.resources/subscriptions/resourcegroups" },
    {
      id: provider + "/networkSecurityGroups/occupied",
      type: "microsoft.network/networksecuritygroups",
      name: "occupied",
      properties: { securityRules: [], subnets: [{ id: workload }] },
    },
    {
      id: aksGroup,
      type: "microsoft.resources/subscriptions/resourcegroups",
      managedBy:
        group + "/providers/Microsoft.ContainerService/managedClusters/fixture",
    },
    {
      id: vnet,
      type: "microsoft.network/virtualnetworks",
      name: "fixture",
      location: "eastus",
      properties: {
        addressSpace: { addressPrefixes: ["10.42.0.0/16"] },
        dhcpOptions: { dnsServers: ["10.42.0.4"] },
        virtualNetworkPeerings: [
          {
            properties: {
              remoteVirtualNetwork: {
                id: provider + "/virtualNetworks/remote",
              },
              allowVirtualNetworkAccess: true,
              peeringState: "Connected",
              peerCompleteVnets: false,
            },
          },
        ],
        subnets,
      },
    },
    {
      id: pe,
      type: "microsoft.network/privateendpoints",
      name: "storage",
      properties: {
        subnet: { id: workload },
        networkInterfaces: [{ id: nic }],
      },
    },
    {
      id: nic,
      type: "microsoft.network/networkinterfaces",
      name: "storage-link",
      properties: {
        enableIPForwarding: false,
        networkSecurityGroup: {
          id: provider + "/networkSecurityGroups/occupied",
        },
        privateEndpoint: { id: pe },
        ipConfigurations: [
          ipConfig(workload, "10.42.1.4"),
          ipConfig(workload, "10.42.1.5"),
        ],
      },
    },
    {
      id: router,
      type: "microsoft.network/networkinterfaces",
      name: "router",
      properties: {
        enableIPForwarding: true,
        ipConfigurations: [ipConfig(vnet + "/subnets/forwarders", "10.42.6.4")],
      },
    },
  ];
  return { rows, scope, vnet, workload, own, router, nic, pe, subnets };
}
export function inventoryTransport(
  tenant: string,
  rowsFor: (sub: string) => Record<string, unknown>[] = (sub) =>
    estate(sub).rows,
): HttpClient {
  return {
    sendRequest(request) {
      const url = new URL(request.url);
      if (url.origin !== "https://management.azure.com")
        throw new Error("Unexpected fixture endpoint.");
      let body: unknown;
      if (
        request.method === "POST" &&
        url.pathname === "/providers/Microsoft.ResourceGraph/resources"
      ) {
        if (typeof request.body !== "string")
          throw new Error("Missing ARG body.");
        const input = JSON.parse(request.body) as {
          subscriptions: string[];
          query: string;
          options: { $skipToken?: string };
        };
        if (
          !input.query.includes("ComputeResources") ||
          !input.query.includes("ResourceContainers")
        )
          throw new Error("Unexpected inventory query");
        const all = input.subscriptions.flatMap(rowsFor);
        const offset = Number(input.options.$skipToken ?? 0),
          data = all.slice(offset, offset + 4),
          more = offset + data.length < all.length;
        body = {
          count: data.length,
          totalRecords: all.length,
          resultTruncated: "false",
          data,
          ...(more && { $skipToken: String(offset + data.length) }),
        };
      } else if (
        request.method === "GET" &&
        url.pathname.endsWith("/Microsoft.Authorization/permissions")
      ) {
        body = { value: [{ actions: ["*"], notActions: [] }] };
      } else if (
        request.method === "GET" &&
        /^\/subscriptions\/[\da-f-]+$/i.test(url.pathname)
      ) {
        body = {
          tenantId: tenant,
          subscriptionId: url.pathname.split("/")[2],
          id: url.pathname,
        };
      } else
        throw new Error(
          "Unexpected fixture read " + request.method + " " + url.pathname,
        );
      return Promise.resolve({
        request,
        status: 200,
        headers: createHttpHeaders({ "x-fixture": randomUUID() }),
        bodyAsText: JSON.stringify(body),
      });
    },
  };
}
