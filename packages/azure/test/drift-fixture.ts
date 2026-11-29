import { createHttpHeaders, type HttpClient } from "@azure/core-rest-pipeline";
import { deploymentFixture } from "./deployment-fixture.ts";

export function driftFixture(subnet: string) {
  const arm = deploymentFixture(subnet);
  arm.control.visible = true;
  const inventoryRows: object[] = [];
  const batches: {
    subscriptions: string[];
    query: string;
    options: { $skipToken?: string };
  }[] = [];
  const flags = { reader: true, graph: true, avnm: true, nics: true };
  const adminRules: object[] = [];
  const ipConfigPages = new Map<string, object[][]>();
  const armReads: string[] = [];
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
          value: flags.reader
            ? [
                {
                  actions: ["*"],
                  notActions: [
                    ...(!flags.avnm
                      ? [
                          "Microsoft.Network/virtualNetworks/listNetworkManagerEffectiveSecurityAdminRules/read",
                        ]
                      : []),
                    ...(!flags.nics
                      ? ["Microsoft.Network/networkInterfaces/read"]
                      : []),
                  ],
                },
              ]
            : [],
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
        if (!flags.avnm || !flags.reader) return json(403, {});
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
          return flags.graph && inventoryRows.length
            ? json(200, {
                data: inventoryRows,
                count: inventoryRows.length,
                totalRecords: inventoryRows.length,
                resultTruncated: false,
              })
            : json(403, {});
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
      const page = url.searchParams.get("page");
      armReads.push(url.pathname + (page === null ? "" : "?page=" + page));
      if (
        !flags.reader ||
        (!flags.nics && url.pathname.includes("/networkinterfaces/"))
      )
        return json(403, {});
      const pages = ipConfigPages.get(url.pathname);
      if (pages) {
        const index = Number(url.searchParams.get("page") ?? "0");
        const next = new URL(url);
        next.searchParams.set("page", String(index + 1));
        return json(200, {
          value: pages[index] ?? [],
          ...(index + 1 < pages.length && { nextLink: next.href }),
        });
      }
      return arm.transport.sendRequest(request);
    },
  };
  return {
    inventoryRows,
    ...arm,
    writer: arm.transport,
    flags,
    batches,
    avnmCalls,
    adminRules,
    ipConfigPages,
    armReads,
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
  const scaleSet =
    provider.replace(/\/microsoft\.network$/i, "/Microsoft.Compute") +
    "/virtualmachinescalesets/pool/virtualmachines/0";
  const subnetResource = fake.resources.get(subnet);
  if (!subnetResource) throw new Error("Missing fixture subnet.");
  const subnetConfigs: { id: string }[] = [];
  for (const [owner, name, selectedSubnet, nsgId, count] of [
    [provider, "edge-nic", subnet, nsg, 2],
    [scaleSet, "edge-open-nic", subnet, null, 1],
    [provider, "other-nic", subnet + "-sibling", nsg, 1],
  ] as const) {
    const id = (owner + "/networkinterfaces/" + name).toLowerCase();
    const configs = Array.from({ length: count }, (_, index) => ({
      id: id + "/ipconfigurations/ip" + String(index),
      properties: {
        provisioningState: "Succeeded",
        subnet: { id: selectedSubnet },
      },
    }));
    const references = configs.map(({ id }) => ({ id }));
    fake.resources.set(id, {
      id,
      properties: {
        provisioningState: "Succeeded",
        ipConfigurations: references,
        ...(nsgId && { networkSecurityGroup: { id: nsgId } }),
      },
    });
    fake.ipConfigPages.set(
      id + "/ipconfigurations",
      configs.map((config) => [config]),
    );
    if (selectedSubnet === subnet) subnetConfigs.push(...references);
    else {
      const other = fake.resources.get(selectedSubnet);
      if (other) other.properties.ipConfigurations = references;
    }
  }
  subnetResource.properties.ipConfigurations = subnetConfigs;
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
