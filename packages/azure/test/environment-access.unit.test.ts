import { createHttpHeaders, type HttpClient } from "@azure/core-rest-pipeline";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  azureEnvironmentAccess,
  checkScope,
  managementScope,
  subscriptionScope,
} from "../src/environment-access.js";
import { azureRead } from "../src/read.js";
import {
  flowReaderCondition,
  requiredActions,
  requiredDataActions,
} from "../src/actions.js";

// Every request is consumed by the injected transport; no credential provider or network connection is used.
const tenant = randomUUID(),
  sub = randomUUID();
function fixture(...bodies: unknown[]) {
  const transport = vi.fn<HttpClient["sendRequest"]>((request) =>
    Promise.resolve({
      request,
      headers: createHttpHeaders(),
      status: 200,
      bodyAsText: JSON.stringify(bodies.shift()),
    }),
  );
  const api = azureEnvironmentAccess(
    tenant,
    azureRead(
      {
        getToken: () =>
          Promise.resolve({
            token: randomUUID(),
            expiresOnTimestamp: Date.now() + 3600000,
          }),
      },
      { run: async (_scope, send) => (await send()).value },
      { sendRequest: transport },
    ),
  );
  return { api, transport };
}
describe("ARM Environment access", () => {
  it("checks the Flow Reader data action and its workspace table condition separately from control-plane access", async () => {
    const role = "Flow Reader";
    const scope =
      subscriptionScope(sub) +
      "/resourceGroups/flow/providers/Microsoft.OperationalInsights/workspaces/log";
    const data = requiredDataActions(role);
    expect(data).toEqual([
      "Microsoft.OperationalInsights/workspaces/tables/data/read",
    ]);
    const control = { actions: ["*"], notActions: [] };
    const conditional = {
      actions: [],
      notActions: [],
      dataActions: data,
      conditionVersion: "2.0",
      condition: flowReaderCondition,
    };
    for (const [grant, missing, unverified] of [
      [conditional, [], []],
      [{ ...conditional, notDataActions: data }, data, []],
      [
        {
          ...conditional,
          condition: flowReaderCondition.replace(
            "NTANetAnalytics",
            "OtherTable",
          ),
        },
        [],
        data,
      ],
      [{ actions: data, notActions: [] }, data, []],
    ] as const) {
      const { api } = fixture({ value: [control, grant] });
      expect(await checkScope(api, scope, [role])).toEqual([
        { role, scope, missing, unverified },
      ]);
    }
  });
  it("retries a throttled GET and refuses to follow redirects with the Tool identity", async () => {
    const { api, transport } = fixture({ value: [] });
    transport.mockImplementationOnce((request) =>
      Promise.resolve({
        request,
        status: 429,
        headers: createHttpHeaders({ "retry-after": "0" }),
      }),
    );
    expect(await api.permissions(subscriptionScope(sub))).toEqual([]);
    expect(transport).toHaveBeenCalledTimes(2);
    transport.mockClear().mockImplementationOnce((request) =>
      Promise.resolve({
        request,
        status: 302,
        headers: createHttpHeaders({
          location: "https://elsewhere.example.test/",
        }),
      }),
    );
    await expect(api.permissions(subscriptionScope(sub))).rejects.toThrow();
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it("reads expanded management groups, verifies subscriptions in the Instance tenant and rejects incomplete children", async () => {
    const group = (id: string, children: unknown[]) => ({
      id: managementScope(id),
      properties: { tenantId: tenant, children },
    });
    const { api, transport } = fixture(
      group("root", [
        {
          name: "leaf",
          type: "Microsoft.Management/managementGroups",
          id: managementScope("leaf"),
        },
      ]),
      group("leaf", [
        { name: sub, type: "/subscriptions", id: subscriptionScope(sub) },
      ]),
      { subscriptionId: sub, id: subscriptionScope(sub), tenantId: tenant },
    );
    expect(await api.groupInventory("root")).toEqual({
      groups: ["root", "leaf"],
      subscriptions: [sub],
    });
    await api.verifySubscription(sub);
    expect(transport.mock.calls.map(([request]) => request.url)).toEqual([
      "https://management.azure.com" +
        managementScope("root") +
        "?api-version=2020-05-01&$expand=children",
      "https://management.azure.com" +
        managementScope("leaf") +
        "?api-version=2020-05-01&$expand=children",
      "https://management.azure.com" +
        subscriptionScope(sub) +
        "?api-version=2022-12-01",
    ]);
    for (const bad of [
      { id: managementScope("root"), properties: { tenantId: tenant } },
      group("root", [{ name: sub, type: "/subscriptions", id: "/other" }]),
      group("root", [{ type: "unknown" }]),
    ])
      await expect(fixture(bad).api.groupInventory("root")).rejects.toThrow();
    await expect(
      fixture({
        subscriptionId: sub,
        id: subscriptionScope(sub),
        tenantId: randomUUID(),
      }).api.verifySubscription(sub),
    ).rejects.toThrow();
  });

  it("evaluates every page, role-local wildcard exclusions, conditional grants and separate data actions", async () => {
    const scope = subscriptionScope(sub),
      next =
        "https://management.azure.com" +
        scope +
        "/providers/Microsoft.Authorization/permissions?api-version=2022-04-01&$skiptoken=two";
    const action = "Microsoft.Network/networkSecurityGroups/write",
      other = "Microsoft.Network/virtualNetworks/subnets/write";
    const { api, transport } = fixture(
      {
        value: [{ actions: ["MICROSOFT.NETWORK/*"], notActions: ["*/write"] }],
        nextLink: next,
      },
      {
        value: [
          { actions: [action], notActions: [] },
          {
            actions: [other],
            notActions: [],
            condition: "restricted",
            conditionVersion: "2.0",
          },
          { actions: [], notActions: [], dataActions: ["*"] },
        ],
      },
    );
    const [report] = await checkScope(api, scope, ["Writer"]);
    expect(report).toEqual({
      scope,
      role: "Writer",
      missing: [],
      unverified: [other],
    });
    expect(transport.mock.calls).toHaveLength(2);
    expect(transport.mock.calls[1]?.[0].method).toBe("GET");
    expect(requiredActions.Reader).toContain(
      "Microsoft.Network/applicationGateways/read",
    );
    expect(requiredActions.Reader).toContain(
      "Microsoft.Compute/virtualMachines/read",
    );
    expect(requiredActions.Reader).toHaveLength(33);
    expect(requiredActions.Writer).toHaveLength(5);
  });
  it("fails closed for partial pages, unexpected continuations, malformed grants and conditions", async () => {
    const scope = subscriptionScope(sub),
      page =
        "https://management.azure.com" +
        scope +
        "/providers/Microsoft.Authorization/permissions?api-version=2022-04-01";
    for (const bad of [
      { value: [{ actions: ["*"] }] },
      { value: [{ actions: ["*"], notActions: [null] }] },
      {
        value: [{ actions: ["*"], notActions: [] }],
        nextLink: "https://elsewhere.example.test/",
      },
      { value: [], nextLink: page },
      {
        value: [{ actions: ["*"], notActions: [] }],
        nextLink: page + "&next=2",
      },
      { incomplete: true },
    ]) {
      const { api } = fixture(bad, { error: "unreadable" });
      const [report] = await checkScope(api, scope, ["Reader"]);
      expect(report?.unverified).toEqual(requiredActions.Reader);
      expect(report?.missing).toEqual([]);
    }
  });
});
