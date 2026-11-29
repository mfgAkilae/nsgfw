import { expect, it } from "vitest";
import { writerEvidence } from "../src/writer-evidence.js";
import type { AzureRead } from "../src/read.js";
import type { WriterTarget } from "@nsgfw/model";

const subscription = "aaa00000-0000-4000-8000-000000000002";
const base =
  "/subscriptions/" +
  subscription +
  "/resourcegroups/network/providers/microsoft.network/";
const vnet = base + "virtualnetworks/spoke";
const subnet = vnet + "/subnets/edge";
const nsg = base + "networksecuritygroups/legacy";
const target: WriterTarget = {
  environmentId: "test",
  subnetId: subnet,
  nsgId: nsg,
  instanceId: "ours",
  ownNsg: false,
};
const at = "2026-11-27T00:00:00.000Z";

it("reads tags, resource changes, and Activity Log only for resources relevant to the handover", async () => {
  const deploymentRead = {
    get: (id: string) =>
      Promise.resolve({
        id,
        tags: { "NSGFW-Managed-By": "foreign", "nsgfw-version": "8" },
      }),
  };
  const read: AzureRead = (url, request) => {
    if (url.pathname.includes("Microsoft.ResourceGraph")) {
      expect(request).toMatchObject({ subscriptions: [subscription] });
      const data = [
        { id: "/subscriptions/" + subscription },
        {
          id: "change-1",
          target: nsg + "/securityrules/https",
          at,
          actor: "terraform-spn",
          client: "Terraform",
        },
        { id: "change-2", target: nsg, at, actor: "OUR-TOOL" },
      ];
      return Promise.resolve({
        data,
        count: data.length,
        totalRecords: data.length,
        resultTruncated: "false",
      });
    }
    if (url.pathname.includes("Microsoft.Insights")) {
      expect(url.pathname).toContain(subscription);
      expect(url.searchParams.get("$filter")).toContain(
        "resourceGroupName eq 'network'",
      );
      return Promise.resolve({
        value: [vnet, vnet + "/subnets/other"].map((resourceId) => ({
          resourceId,
          eventDataId: "event-" + resourceId,
          eventTimestamp: at,
          caller: "bicep-spn",
          status: { value: "Succeeded" },
          operationName: { value: "Microsoft.Network/virtualNetworks/write" },
        })),
      });
    }
    expect(url.pathname).toBe(vnet);
    return Promise.resolve({
      id: vnet,
      tags: { "Managed-By": "Bicep", ignored: "unrelated" },
    });
  };
  const evidence = await writerEvidence(read, deploymentRead, ["our-tool"])(
    target,
  );
  expect(evidence[0]?.source).toBe("markers");
  expect(evidence[0]?.status).toBe("complete");
  const tags = evidence[0]?.findings ?? [];
  expect(new Set(tags)).toEqual(
    new Set([
      { resourceId: vnet, operation: "managed-by", value: "Bicep" },
      { resourceId: nsg, operation: "nsgfw-managed-by", value: "foreign" },
      { resourceId: nsg, operation: "nsgfw-version", value: "8" },
    ]),
  );
  expect(evidence.slice(1)).toEqual([
    {
      source: "resourceChanges",
      status: "complete",
      findings: [
        {
          resourceId: nsg + "/securityrules/https",
          recordId: "change-1",
          at,
          value: "terraform-spn",
          client: "Terraform",
        },
      ],
    },
    {
      source: "activityLog",
      status: "complete",
      findings: [
        {
          resourceId: vnet,
          recordId: "event-" + vnet,
          at,
          value: "bicep-spn",
          operation: "Microsoft.Network/virtualNetworks/write",
        },
      ],
    },
  ]);
});

it("distinguishes inconclusive reads from a known own marker or an empty successful read", async () => {
  const read: AzureRead = (url) => {
    if (url.pathname.includes("Microsoft.ResourceGraph"))
      return Promise.resolve({
        data: [],
        count: 0,
        totalRecords: 0,
        resultTruncated: "false",
      }); // Missing subscription witness.
    if (url.pathname.includes("Microsoft.Insights"))
      return Promise.resolve({ value: [] });
    return Promise.resolve({ id: vnet, tags: {} });
  };
  const resources = {
    get: (id: string) =>
      Promise.resolve({
        id,
        tags: {
          "nsgfw-managed-by": "ours",
          "nsgfw-zone": "old-zone",
        },
      }),
  };
  const scan = writerEvidence(read, resources, [], () =>
    Promise.reject(new Error("Repository unavailable")),
  );
  expect(await scan({ ...target, ownNsg: true })).toEqual([
    { source: "markers", status: "complete", findings: [] },
    { source: "resourceChanges", status: "unknown", findings: [] },
    { source: "activityLog", status: "complete", findings: [] },
    { source: "repository", status: "unknown", findings: [] },
  ]);
  expect((await scan(target))[0]?.findings).toHaveLength(2);
});
