import { createHttpHeaders, type HttpClient } from "@azure/core-rest-pipeline";
import { deploymentFixture } from "./deployment-fixture.ts";

export function driftFixture(subnet: string) {
  const arm = deploymentFixture(subnet);
  arm.control.visible = true;
  const batches: {
    subscriptions: string[];
    query: string;
    options: { $skipToken?: string };
  }[] = [];
  const flags = { reader: true, graph: true, avnm: true, nics: true };
  const adminRules: object[] = [];
  const nicRows: object[] = [];
  const avnmCalls: object[] = [];
  const layers = { onAvnmRead: async () => {} };
  let hits: string[] = [];
  const transport: HttpClient = {
    async sendRequest(request) {
      const url = new URL(request.url);
      if (url.origin !== "https://management.azure.com")
        throw new Error("Unexpected test URL.");
      const headers = createHttpHeaders();
      function json(status: number, body: object) {
        return Promise.resolve({
          request,
          status,
          headers,
          bodyAsText: JSON.stringify(body),
        });
      }
      if (request.method === "GET" && url.pathname.endsWith("/permissions"))
        return json(200, {
          value: flags.reader ? [{ actions: ["*"], notActions: [] }] : [],
        });
      if (
        request.method === "POST" &&
        url.pathname.endsWith(
          "/listNetworkManagerEffectiveSecurityAdminRules",
        ) &&
        typeof request.body === "string"
      ) {
        const body = JSON.parse(request.body) as { skipToken?: string };
        avnmCalls.push(body);
        await layers.onAvnmRead();
        if (!flags.avnm) return json(403, {});
        const offset = Number(body.skipToken ?? "0");
        return json(200, {
          value: adminRules.slice(offset, offset + 1),
          ...(offset + 1 < adminRules.length && {
            skipToken: String(offset + 1),
          }),
        });
      }
      if (
        request.method === "POST" &&
        url.pathname === "/providers/Microsoft.ResourceGraph/resources" &&
        typeof request.body === "string"
      ) {
        const query = JSON.parse(request.body) as (typeof batches)[number];
        if (!query.query.startsWith("resourcechanges")) {
          if (!flags.nics) return json(403, {});
          const data = [
            ...query.subscriptions.map((sub) => ({
              id: "/subscriptions/" + sub,
              type: "microsoft.resources/subscriptions",
            })),
            ...nicRows,
          ];
          return json(200, {
            data,
            count: data.length,
            totalRecords: data.length,
            resultTruncated: "false",
          });
        }
        batches.push(query);
        if (!flags.graph) return json(403, {});
        const offset = Number(query.options.$skipToken ?? "0");
        const data = hits
          .slice(offset, offset + 1)
          .map((target) => ({ target }));
        const more = offset + data.length < hits.length;
        return json(200, {
          data,
          count: data.length,
          totalRecords: hits.length,
          resultTruncated: "false",
          ...(more && { $skipToken: String(offset + data.length) }),
        });
      }
      if (request.method !== "GET") throw new Error("Drift attempted a write.");
      return arm.transport.sendRequest(request);
    },
  };
  return {
    ...arm,
    flags,
    batches,
    avnmCalls,
    adminRules,
    nicRows,
    layers,
    transport,
    changes: (...ids: string[]) => {
      hits = ids;
    },
  };
}

export function seedSecurityLayers(
  fake: ReturnType<typeof driftFixture>,
  subnet: string,
  nsg: string,
) {
  const provider = nsg.split("/networksecuritygroups/")[0];
  if (!provider) throw new Error("Missing fixture NSG provider.");
  const manager = provider + "/networkManagers/netops";
  for (const [direction, name] of [
    ["Inbound", "block-admin-ssh"],
    ["Outbound", "always-allow-dns"],
  ] as const) {
    fake.adminRules.push({
      id:
        manager +
        "/securityAdminConfigurations/policy/ruleCollections/guard/rules/" +
        name,
      kind: "Custom",
      ruleCollectionAppliesToGroups: [
        { networkGroupId: manager + "/networkGroups/workloads" },
      ],
      properties: {
        priority: 100,
        direction,
        access: direction === "Inbound" ? "Deny" : "AlwaysAllow",
        protocol: "Tcp",
        sources: [{ addressPrefix: "*", addressPrefixType: "IPPrefix" }],
        destinations: [
          { addressPrefix: "10.1.0.0/24", addressPrefixType: "IPPrefix" },
        ],
        sourcePortRanges: ["*"],
        destinationPortRanges: [direction === "Inbound" ? "22" : "53"],
      },
    });
  }
  for (const [name, selectedSubnet, nsgId] of [
    ["edge-nic", subnet, nsg],
    ["edge-open-nic", subnet, null],
    ["other-nic", subnet + "-sibling", nsg],
  ] as const) {
    fake.nicRows.push({
      id: provider + "/networkinterfaces/" + name,
      type: "microsoft.network/networkinterfaces",
      properties: {
        ipConfigurations: [{ properties: { subnet: { id: selectedSubnet } } }],
        ...(nsgId && { networkSecurityGroup: { id: nsgId } }),
      },
    });
  }
  const ruleFields = {
    sourceAddressPrefix: "*",
    destinationAddressPrefix: "*",
    sourcePortRange: "*",
    destinationPortRange: "*",
    protocol: "*",
  };
  fake.resources.set(nsg, {
    id: nsg,
    location: "eastus",
    properties: {
      provisioningState: "Succeeded",
      securityRules: [
        {
          name: "deny-nic-inbound",
          properties: {
            ...ruleFields,
            access: "Deny",
            direction: "Inbound",
            priority: 103,
          },
        },
      ],
      defaultSecurityRules: [
        {
          name: "AllowInternetOutBound",
          properties: {
            ...ruleFields,
            access: "Allow",
            direction: "Outbound",
            priority: 65001,
          },
        },
      ],
    },
  });
}
