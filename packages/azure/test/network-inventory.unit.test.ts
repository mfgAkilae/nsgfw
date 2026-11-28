import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { AzureReadBudget } from "@nsgfw/model/inventory";
import { azureRead } from "../src/read.js";
import { readNetworkInventory } from "../src/resource-graph.js";
import {
  estate,
  fakeCredential,
  inventoryTransport,
} from "./inventory-fixture.js";

const budget: AzureReadBudget = {
  run: async (_scope, send) => (await send()).value,
};

it("reads all ARG pages and classifies each observed subnet from its evidence", async () => {
  const sub = randomUUID();
  const sample = estate(sub);
  const transport = inventoryTransport(randomUUID());
  const requests = vi.spyOn(transport, "sendRequest");
  const snapshot = await readNetworkInventory(
    azureRead(fakeCredential, budget, transport),
    [sub],
    [sample.own],
  );
  expect(requests.mock.calls.length).toBeGreaterThan(1);
  expect(snapshot.vnets).toMatchObject([
    {
      addressSpaces: ["10.42.0.0/16"],
      peerings: [
        {
          connected: true,
          allowVirtualNetworkAccess: true,
          coversWholeVnet: false,
        },
      ],
    },
  ]);
  expect(snapshot.networkInterfaces).toHaveLength(2);
  expect(snapshot.privateEndpoints).toHaveLength(1);
  expect(snapshot.privateEndpointSubnetIds).toEqual([
    sample.workload.toLowerCase(),
  ]);
  expect(
    snapshot.subnets.find((s) => s.id === sample.workload.toLowerCase()),
  ).toMatchObject({
    privateEndpointIps: ["10.42.1.4", "10.42.1.5"],
    privateEndpointNetworkPolicies: "Disabled",
  });
  expect(
    Object.fromEntries(
      snapshot.subnets.map((s) => [s.name, s.reasons.map((r) => r.code)]),
    ),
  ).toEqual({
    workload: [],
    hosting: ["toolSubnet"],
    GatewaySubnet: ["reservedSubnet"],
    RouteServerSubnet: ["reservedSubnet"],
    AzureFirewallSubnet: ["reservedSubnet"],
    forwarders: ["forwardingNic"],
    sql: ["serviceDelegation"],
    analytics: ["serviceDelegation"],
    nodes: ["aksManagedNsg"],
    AzureBastionSubnet: [],
    apps: [],
  });
});

it.each([
  "missing endpoint NIC",
  "missing subscription",
  "truncated final page",
])("rejects an incomplete snapshot with %s", async (problem) => {
  const sub = randomUUID();
  const sample = estate(sub);
  const hidden = problem === "missing endpoint NIC" ? sample.nic : sample.scope;
  const transport = inventoryTransport(randomUUID(), () =>
    sample.rows.filter((row) => row.id !== hidden),
  );
  const read =
    problem === "truncated final page"
      ? () =>
          Promise.resolve({
            count: 0,
            totalRecords: 1,
            resultTruncated: true,
            data: [],
          })
      : azureRead(fakeCredential, budget, transport);
  await expect(readNetworkInventory(read, [sub], [])).rejects.toThrow();
});
