import { randomUUID } from "node:crypto";
import { createHttpHeaders, type HttpClient } from "@azure/core-rest-pipeline";
import { expect, it, vi } from "vitest";
import type { AzureReadBudget } from "@nsgfw/model/inventory";
import { azureRead } from "../src/read.js";
import { readNetworkInventory } from "../src/resource-graph.js";
import { armMemberEvidence } from "../src/deleted-resources.js";
import { armStatusFixture } from "./arm-status-fixture.js";
import {
  estate,
  fakeCredential,
  inventoryTransport,
} from "./inventory-fixture.js";

const budget: AzureReadBudget = {
  run: async (_scope, send) => (await send()).value,
};

it.each([
  { failures: 1, retryAfter: "1", attempts: 2, succeeds: true },
  { failures: 3, retryAfter: "0", attempts: 3, succeeds: false },
  { failures: 1, retryAfter: "90", attempts: 1, succeeds: false },
])(
  "honours Retry-After and bounds retries for $failures throttled responses with delay $retryAfter",
  async ({ failures, retryAfter, attempts, succeeds }) => {
    const times: number[] = [];
    const cooldowns: number[] = [];
    const transport: HttpClient = {
      sendRequest(request) {
        times.push(performance.now());
        const status = times.length <= failures ? 429 : 200;
        return Promise.resolve({
          request,
          status,
          headers: createHttpHeaders({ "retry-after": retryAfter }),
          bodyAsText: "{}",
        });
      },
    };
    const read = azureRead(
      fakeCredential,
      {
        run: async (_scope, send) => {
          const response = await send();
          cooldowns.push(response.cooldownMs);
          return response.value;
        },
      },
      transport,
    );
    const result = read(
      new URL(
        "https://management.azure.com/providers/Microsoft.ResourceGraph/resources",
      ),
      { query: "fixture" },
    );
    if (succeeds) {
      await expect(result).resolves.toEqual({});
      expect((times.at(-1) ?? 0) - (times[0] ?? 0)).toBeGreaterThanOrEqual(990);
    } else await expect(result).rejects.toThrow();
    expect(times).toHaveLength(attempts);
    expect(cooldowns[0]).toBe(Number(retryAfter) * 1000);
  },
);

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
      dnsServers: ["10.42.0.4"],
      peerings: [
        {
          connected: true,
          allowVirtualNetworkAccess: true,
          coversWholeVnet: false,
        },
      ],
    },
  ]);
  expect(snapshot.nsgs).toMatchObject([
    {
      name: "occupied",
      subnetIds: [sample.workload.toLowerCase()],
      nicIds: [sample.nic.toLowerCase()],
      rules: [],
    },
  ]);
  expect(snapshot.networkInterfaces).toHaveLength(2);
  expect(snapshot.naming?.subscriptions[sample.scope]).toBe("Development");
  expect(snapshot.naming?.nsgIds[0]).toMatch(
    /networksecuritygroups\/occupied$/,
  );
  expect(snapshot.privateEndpoints).toHaveLength(1);
  expect(snapshot.privateEndpointSubnetIds).toEqual([
    sample.workload.toLowerCase(),
  ]);
  expect(
    snapshot.subnets.find((s) => s.id === sample.workload.toLowerCase()),
  ).toMatchObject({
    nsgId: snapshot.nsgs?.[0]?.id.toLowerCase(),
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

it("keeps a marked NSG and its inverse attachment evidence separate from ordinary onboarding candidates", async () => {
  const subscription = randomUUID(),
    sample = estate(subscription),
    owner = randomUUID();
  const marked = sample.rows.find((row) => row.name === "occupied");
  if (!marked) throw Error("Missing NSG");
  marked.tags = { "NSGFW-Managed-By": owner, "nsgfw-version": "4" };
  const read = azureRead(
    fakeCredential,
    budget,
    inventoryTransport(randomUUID(), () => sample.rows),
  );
  const result = await readNetworkInventory(read, [subscription], []);
  expect(result.nsgs).toEqual([]);
  expect(result.managedNsgs).toMatchObject([
    {
      owner,
      snapshot: {
        recoveryMarkers: { "nsgfw-managed-by": owner, "nsgfw-version": "4" },
        subnetIds: [sample.workload.toLowerCase()],
        nicIds: [sample.nic.toLowerCase()],
      },
    },
  ]);
});

it("counts an NSG or ASG whose owner marker is empty as unmanaged and keeps the inventory complete", async () => {
  const subscription = randomUUID(),
    sample = estate(subscription);
  const cleared = sample.rows.find((row) => row.name === "occupied");
  if (!cleared) throw Error("Missing NSG");
  const markers = {
    "nsgfw-managed-by": "",
    "nsgfw-zone": "",
    "nsgfw-version": "",
  };
  cleared.tags = markers;
  const [group] = sample.vnet.split("/providers/");
  const asgId =
    (group ?? "") + "/providers/microsoft.network/applicationsecuritygroups/";
  for (const [name, owner] of [
    ["cleared", ""],
    ["marked", "other-instance"],
  ] as const)
    sample.rows.push({
      id: asgId + name,
      type: "microsoft.network/applicationsecuritygroups",
      tags: { "nsgfw-managed-by": owner },
    });
  const read = azureRead(
    fakeCredential,
    budget,
    inventoryTransport(randomUUID(), () => sample.rows),
  );
  const result = await readNetworkInventory(read, [subscription], []);
  expect(result.managedNsgs).toBeUndefined();
  // The markers stay as Azure has them: a later GET is compared with them.
  expect(result.nsgs).toMatchObject([{ recoveryMarkers: markers }]);
  expect(result.externalAsgs).toEqual([
    {
      id: (asgId + "cleared").toLowerCase(),
      members: [],
      ipv6OnlyMemberIds: [],
    },
    {
      id: (asgId + "marked").toLowerCase(),
      owner: "other-instance",
      members: [],
      ipv6OnlyMemberIds: [],
    },
  ]);
});

it("rejects conflicting NSG and subnet attachment observations", async () => {
  const sub = randomUUID(),
    sample = estate(sub);
  const workload = sample.subnets.find((s) => s.id === sample.workload);
  if (!workload) throw new Error("Missing fixture subnet");
  Object.assign(workload.properties, {
    networkSecurityGroup: {
      id: sample.vnet.replace(
        "virtualNetworks/fixture",
        "networkSecurityGroups/other",
      ),
    },
  });
  const read = azureRead(
    fakeCredential,
    budget,
    inventoryTransport(randomUUID(), () => sample.rows),
  );
  await expect(readNetworkInventory(read, [sub], [])).rejects.toThrow(
    "Incomplete network inventory",
  );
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

it("verifies a gateway SKU through the subnet reference and retains evidence if the gateway is unreadable", async () => {
  const sub = randomUUID(),
    sample = estate(sub);
  const gateway = sample.vnet.replace(
    "/virtualNetworks/fixture",
    "/applicationGateways/edge",
  );
  const workload = sample.subnets[0];
  if (!workload) throw new Error("Missing fixture subnet");
  Object.assign(workload.properties, {
    applicationGatewayIPConfigurations: [
      { id: gateway + "/gatewayIPConfigurations/frontend" },
    ],
  });
  const read = () =>
    readNetworkInventory(
      azureRead(
        fakeCredential,
        budget,
        inventoryTransport(randomUUID(), () => sample.rows),
      ),
      [sub],
      [],
    );
  expect((await read()).subnets[0]?.reasons).toContainEqual({
    code: "unknownGatewaySku",
    evidence: gateway.toLowerCase(),
  });
  sample.rows.push({
    id: gateway,
    type: "Microsoft.Network/applicationGateways",
    properties: {},
  });
  expect((await read()).subnets[0]?.reasons).toContainEqual({
    code: "unknownGatewaySku",
    evidence: gateway.toLowerCase(),
  });
  sample.rows.pop();
  sample.rows.push({
    id: gateway,
    type: "Microsoft.Network/applicationGateways",
    properties: { sku: { tier: "WAF_v2" } },
  });
  expect((await read()).subnets[0]).toMatchObject({
    applicationGatewayV2: true,
    reasons: [],
  });
});

it("reads stable External ASG IDs from IPv4 membership on scale-set and AKS interfaces", async () => {
  const sub = randomUUID();
  const sample = estate(sub);
  const [group] = sample.vnet.split("/providers/");
  if (!group) throw new Error("Missing fixture resource group");
  const asgId =
    group + "/providers/microsoft.network/applicationsecuritygroups/workers";
  const scaleSetNic =
    group +
    "/providers/microsoft.compute/virtualmachinescalesets/nodepool/virtualmachines/0/networkinterfaces/node";
  const aksNic = group + "/providers/microsoft.network/networkinterfaces/aks";
  const ipv6Only = aksNic + "-ipv6";
  const config = (privateIPAddress: string, isMember: boolean) => ({
    properties: {
      privateIPAddress,
      subnet: { id: sample.workload },
      applicationSecurityGroups: isMember ? [{ id: asgId.toUpperCase() }] : [],
    },
  });
  const nic = (id: string, type: string, ipConfigurations: unknown[]) => ({
    id,
    name: "node",
    type,
    properties: { enableIPForwarding: false, ipConfigurations },
  });
  sample.rows.push(
    {
      id: asgId,
      type: "microsoft.network/applicationsecuritygroups",
      tags: { "nsgfw-managed-by": "other-instance" },
    },
    nic(
      scaleSetNic,
      "microsoft.compute/virtualmachinescalesets/virtualmachines/networkinterfaces",
      [config("10.42.1.14", true), config("fd42::14", false)],
    ),
    nic(aksNic, "microsoft.network/networkinterfaces", [
      config("10.42.1.15", true),
    ]),
    nic(ipv6Only, "microsoft.network/networkinterfaces", [
      config("10.42.1.16", false),
      config("fd42::16", true),
    ]),
  );
  const snapshot = await readNetworkInventory(
    azureRead(
      fakeCredential,
      budget,
      inventoryTransport(randomUUID(), () => sample.rows),
    ),
    [sub],
    [],
  );
  expect(snapshot.externalAsgs).toEqual([
    {
      id: asgId.toLowerCase(),
      owner: "other-instance",
      members: [
        {
          id: scaleSetNic.toLowerCase(),
          addresses: [
            { subnetId: sample.workload.toLowerCase(), address: "10.42.1.14" },
            { subnetId: sample.workload.toLowerCase(), address: "fd42::14" },
          ],
        },
        {
          id: aksNic.toLowerCase(),
          addresses: [
            { subnetId: sample.workload.toLowerCase(), address: "10.42.1.15" },
          ],
        },
      ],
      ipv6OnlyMemberIds: [ipv6Only.toLowerCase()],
    },
  ]);
});

it("collects private endpoint ASG membership from the endpoint across its interfaces", async () => {
  const sub = randomUUID();
  const sample = estate(sub);
  const [group] = sample.vnet.split("/providers/");
  if (!group) throw new Error("Missing fixture resource group");
  const asgId =
    group + "/providers/microsoft.network/applicationsecuritygroups/endpoints";
  const endpoint = sample.rows.find((row) => row.id === sample.pe);
  if (!endpoint?.properties || typeof endpoint.properties !== "object")
    throw new Error("Missing private endpoint fixture");
  const additionalNic = sample.nic + "-v6";
  Object.assign(endpoint.properties, {
    applicationSecurityGroups: [{ id: asgId }],
    networkInterfaces: [{ id: sample.nic }, { id: additionalNic }],
  });
  sample.rows.push(
    { id: asgId, type: "microsoft.network/applicationsecuritygroups" },
    {
      id: additionalNic,
      type: "microsoft.network/networkinterfaces",
      name: "additional-endpoint-nic",
      properties: {
        enableIPForwarding: false,
        ipConfigurations: [
          {
            properties: {
              subnet: { id: sample.workload },
              privateIPAddress: "fd42::11",
            },
          },
        ],
      },
    },
  );
  const read = azureRead(
    fakeCredential,
    budget,
    inventoryTransport(randomUUID(), () => sample.rows),
  );
  const snapshot = await readNetworkInventory(read, [sub], []);
  expect(snapshot.externalAsgs).toEqual([
    {
      id: asgId.toLowerCase(),
      members: [
        {
          id: sample.nic.toLowerCase(),
          privateEndpoint: true,
          addresses: [
            { subnetId: sample.workload.toLowerCase(), address: "10.42.1.4" },
            { subnetId: sample.workload.toLowerCase(), address: "10.42.1.5" },
          ],
        },
        {
          id: additionalNic.toLowerCase(),
          privateEndpoint: true,
          addresses: [
            { subnetId: sample.workload.toLowerCase(), address: "fd42::11" },
          ],
        },
      ],
      ipv6OnlyMemberIds: [],
    },
  ]);
});

it("rejects partial inventory when a NIC refers to an absent in-scope ASG", async () => {
  const sub = randomUUID();
  const sample = estate(sub);
  const [group] = sample.vnet.split("/providers/");
  if (!group) throw new Error("Missing fixture resource group");
  const missing =
    group +
    "/providers/microsoft.network/applicationsecuritygroups/not-returned";
  sample.rows.push({
    id: sample.nic + "-workload",
    type: "microsoft.network/networkinterfaces",
    name: "workload",
    properties: {
      enableIPForwarding: false,
      ipConfigurations: [
        {
          properties: {
            subnet: { id: sample.workload },
            privateIPAddress: "10.42.1.16",
            applicationSecurityGroups: [{ id: missing }],
          },
        },
      ],
    },
  });
  await expect(
    readNetworkInventory(
      azureRead(
        fakeCredential,
        budget,
        inventoryTransport(randomUUID(), () => sample.rows),
      ),
      [sub],
      [],
    ),
  ).rejects.toThrow("Incomplete network inventory.");
});

it("rejects an omitted in-scope ASG referenced only by an NSG rule", async () => {
  const sub = randomUUID();
  const sample = estate(sub);
  const nsg = sample.rows.find((row) => row.name === "occupied");
  if (
    typeof nsg?.id !== "string" ||
    !nsg.properties ||
    typeof nsg.properties !== "object"
  )
    throw new Error("Missing NSG fixture");
  const asgId = sample.vnet.replace(
    /virtualnetworks\/[^/]+$/i,
    "applicationsecuritygroups/rule-only",
  );
  for (const side of ["source", "destination"] as const) {
    Object.assign(nsg.properties, {
      securityRules: [
        {
          id: nsg.id + "/securityRules/Allow-Group",
          name: "Allow-Group",
          properties: {
            [side + "ApplicationSecurityGroups"]: [{ id: asgId.toUpperCase() }],
          },
        },
      ],
    });
    const read = azureRead(
      fakeCredential,
      budget,
      inventoryTransport(randomUUID(), () => sample.rows),
    );
    await expect(readNetworkInventory(read, [sub], [])).rejects.toThrow(
      "Incomplete network inventory.",
    );
  }
  sample.rows.push({
    id: asgId,
    type: "microsoft.network/applicationsecuritygroups",
  });
  const read = azureRead(
    fakeCredential,
    budget,
    inventoryTransport(randomUUID(), () => sample.rows),
  );
  const complete = await readNetworkInventory(read, [sub], []);
  expect(complete.nsgs?.[0]?.asgMembers).toEqual({ [asgId.toLowerCase()]: [] });
});

it("records the IPv4 members whose IPv6 IP configuration is in the same ASG", async () => {
  const sub = randomUUID();
  const sample = estate(sub);
  const [group] = sample.vnet.split("/providers/");
  if (!group) throw new Error("Missing fixture resource group");
  const asgId =
    group + "/providers/microsoft.network/applicationsecuritygroups/legacy";
  const config = (privateIPAddress: string, isMember: boolean) => ({
    properties: {
      privateIPAddress,
      subnet: { id: sample.workload },
      applicationSecurityGroups: isMember ? [{ id: asgId }] : [],
    },
  });
  const nic = (name: string, ipConfigurations: unknown[]) => ({
    id: group + "/providers/microsoft.network/networkinterfaces/" + name,
    name,
    type: "microsoft.network/networkinterfaces",
    properties: { enableIPForwarding: false, ipConfigurations },
  });
  sample.rows.push(
    { id: asgId, type: "microsoft.network/applicationsecuritygroups" },
    nic("dual", [config("10.42.1.20", true), config("fd42::20", true)]),
    nic("ipv4", [config("10.42.1.21", true), config("fd42::21", false)]),
  );
  const snapshot = await readNetworkInventory(
    azureRead(
      fakeCredential,
      budget,
      inventoryTransport(randomUUID(), () => sample.rows),
    ),
    [sub],
    [],
  );
  expect(snapshot.externalAsgs?.[0]?.members.map((m) => m.id)).toEqual([
    nic("dual", []).id.toLowerCase(),
    nic("ipv4", []).id.toLowerCase(),
  ]);
  expect(snapshot.dualStackAsgMembers).toEqual({
    [asgId.toLowerCase()]: [nic("dual", []).id.toLowerCase()],
  });
});

it("records an empty dual-stack map when no ASG member is dual-stack", async () => {
  const sub = randomUUID();
  const sample = estate(sub);
  const snapshot = await readNetworkInventory(
    azureRead(
      fakeCredential,
      budget,
      inventoryTransport(randomUUID(), () => sample.rows),
    ),
    [sub],
    [],
  );
  expect(snapshot.externalAsgs).toBeDefined();
  expect(snapshot.dualStackAsgMembers).toEqual({});
});

it("counts a member as deleted only when its ARM GET answers ResourceNotFound or ResourceGroupNotFound", async () => {
  const group =
    "/subscriptions/" +
    randomUUID() +
    "/resourcegroups/rg/providers/microsoft.network/";
  const nic = (name: string) => group + "networkinterfaces/" + name;
  const endpoint = group + "privateendpoints/db";
  const arm = armStatusFixture({
    [nic("gone")]: 404,
    [nic("forbidden")]: 403,
    [nic("failing")]: 500,
    [nic("other-subscription")]: { status: 404, code: "SubscriptionNotFound" },
    [nic("no-code")]: { status: 404, code: undefined },
    [nic("group-gone")]: { status: 404, code: "ResourceGroupNotFound" },
    [endpoint]: 404,
  });
  const { deleted } = await armMemberEvidence(
    azureRead(fakeCredential, budget, arm.transport),
    [
      nic("present"),
      nic("gone"),
      nic("forbidden"),
      nic("failing"),
      nic("other-subscription"),
      nic("no-code"),
      nic("group-gone"),
      endpoint,
      group + "networksecuritygroups/nsg",
      nic("../../networksecuritygroups/nsg"),
    ],
  );
  expect(deleted).toEqual([nic("gone"), nic("group-gone"), endpoint]);
  expect(arm.gets).toEqual([
    nic("present"),
    nic("gone"),
    nic("forbidden"),
    nic("failing"),
    nic("other-subscription"),
    nic("no-code"),
    nic("group-gone"),
    endpoint,
  ]);
});

it("proves which ASGs a network interface holds only from its IPv4 IP configurations", async () => {
  const group =
    "/subscriptions/" +
    randomUUID() +
    "/resourcegroups/rg/providers/microsoft.network/";
  const nic = (name: string) => group + "networkinterfaces/" + name;
  const asg = (name: string) => group + "applicationsecuritygroups/" + name;
  const config = (privateIPAddress: string, asgs: string[]) => ({
    properties: {
      privateIPAddress,
      ...(asgs.length && {
        applicationSecurityGroups: asgs.map((id) => ({ id: id.toUpperCase() })),
      }),
    },
  });
  const body = (...ipConfigurations: unknown[]) => ({
    body: { properties: { ipConfigurations } },
  });
  const arm = armStatusFixture({
    [nic("left")]: body(config("10.0.0.4", []), config("fd00::4", [asg("a")])),
    [nic("kept")]: body(config("10.0.0.5", [asg("a"), asg("b")])),
    [nic("unreadable")]: body(config("not-an-ip", [])),
    [nic("bare")]: 200,
    [asg("gone")]: 404,
  });
  const evidence = await armMemberEvidence(
    azureRead(fakeCredential, budget, arm.transport),
    [nic("left"), nic("kept"), nic("unreadable"), nic("bare"), asg("gone")],
  );
  expect(evidence).toEqual({
    deleted: [asg("gone")],
    ipv4Asgs: { [nic("left")]: [], [nic("kept")]: [asg("a"), asg("b")] },
  });
});
