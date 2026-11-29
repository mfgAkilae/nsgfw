import type { FlowTarget } from "@nsgfw/model";
import { trafficAnalytics } from "../dist/traffic-analytics.js";
import { AzureReadError } from "../dist/read.js";

const customerId = "22222222-2222-4222-8222-222222222222";
export function localTraffic(target: FlowTarget) {
  const sub = target.subnetId.split("/")[2] ?? "";
  const base = "/subscriptions/" + sub + "/resourceGroups/test/providers/";
  const watcher = base + "Microsoft.Network/networkWatchers/local";
  const workspace = base + "Microsoft.OperationalInsights/workspaces/telemetry";
  const nic = base + "Microsoft.Network/networkInterfaces/tap";
  const stamp = "2026-11-01T10:11:12.000Z";
  const columns = [
    "source",
    "destination",
    "sourceHere",
    "destinationHere",
    "protocol",
    "port",
    "allowed",
    "count",
    "lastSeen",
    "aclGroup",
    "aclRule",
    "networkGroups",
  ];
  const primary = [
    "10.0.0.1",
    "10.1.0.2",
    false,
    true,
    "T",
    443,
    true,
    17,
    stamp,
    sub + "/test/nsg",
    "UserRule_test",
    "",
  ];
  const state = {
    calls: [] as {
      url: string;
      body: { query: string; timespan: string };
      auth: string | null;
      prefer: string | null;
    }[],
    scopes: [] as (string | string[])[],
    rows: [primary],
    permissions: undefined as unknown,
    status: 200,
    retryAfter: "",
    partial: "",
    noLog: false,
    deniedLookup: false,
    enabled: true,
    override: false,
    nicOverride: false,
    multiNic: false,
    graphQuery: "",
    missingWatcher: false,
  };
  function lookup(url: URL, query?: object) {
    const path = url.pathname.toLowerCase();
    if (path.includes("microsoft.resourcegraph")) {
      state.graphQuery = JSON.stringify(query);
      return {
        data: [
          {
            id: nic + "-extra",
            nsg: base + "Microsoft.Network/networkSecurityGroups/nic-acl",
          },
        ],
      };
    }
    if (path === target.subnetId.toLowerCase().split("/subnets/")[0])
      return {
        location: "eastus",
        properties: {
          flowLogs: state.missingWatcher
            ? [{ id: watcher + "/flowlogs/missing" }]
            : [],
        },
      };
    if (path.endsWith("/flowlogs/missing")) throw new AzureReadError(403);
    if (path === target.subnetId.toLowerCase())
      return {
        properties: {
          ipConfigurations: [
            { id: nic + "/ipConfigurations/test" },
            ...(state.multiNic
              ? [{ id: nic + "-extra/ipConfigurations/other" }]
              : []),
          ],
        },
      };
    if (path === nic.toLowerCase())
      return {
        properties: {
          networkSecurityGroup: {
            id: base + "Microsoft.Network/networkSecurityGroups/nic-acl",
          },
        },
      };
    if (path.endsWith("/networkwatchers"))
      return { value: [{ id: watcher, location: "eastus" }] };
    if (path.endsWith("/flowlogs")) {
      const log = {
        id: watcher + "/flowLogs/capture",
        properties: {
          enabled: true,
          targetResourceId: target.subnetId.split("/subnets/")[0],
          flowAnalyticsConfiguration: {
            networkWatcherFlowAnalyticsConfiguration: {
              enabled: state.enabled,
              trafficAnalyticsInterval: 10,
              workspaceResourceId: workspace,
            },
          },
        },
      };
      return {
        value: state.noLog
          ? []
          : state.override || state.nicOverride
            ? [
                log,
                {
                  ...log,
                  id: watcher + "/flowLogs/sub",
                  properties: {
                    ...log.properties,
                    targetResourceId: state.nicOverride ? nic : target.subnetId,
                    flowAnalyticsConfiguration: {
                      networkWatcherFlowAnalyticsConfiguration: {
                        enabled: false,
                      },
                    },
                  },
                },
              ]
            : [log],
      };
    }
    if (path === workspace.toLowerCase()) {
      if (state.deniedLookup) throw new AzureReadError(403);
      return { properties: { customerId } };
    }
    throw new Error("Unexpected local ARM request " + url.pathname);
  }
  const reader = trafficAnalytics(
    {
      getToken: (scope) => {
        state.scopes.push(scope);
        return Promise.resolve({
          token: "fixture-only",
          expiresOnTimestamp: 1,
        });
      },
    },
    (url, query) => Promise.resolve(lookup(url, query)),
    (url, init) => {
      if (typeof url !== "string" || typeof init?.body !== "string")
        throw new Error("Unexpected Logs request");
      state.calls.push({
        url,
        body: JSON.parse(init.body) as {
          query: string;
          timespan: string;
        },
        auth: new Headers(init.headers).get("authorization"),
        prefer: new Headers(init.headers).get("prefer"),
      });
      return Promise.resolve(
        Response.json(
          {
            tables: [
              {
                name: "PrimaryResult",
                columns: columns.map((name) => ({ name })),
                rows: state.rows,
              },
            ],
            permissions: state.permissions,
            ...(state.partial && {
              error: {
                code: "PartialError",
                details: [{ code: state.partial }],
              },
            }),
          },
          {
            status: state.status,
            headers: state.retryAfter
              ? { "Retry-After": state.retryAfter }
              : {},
          },
        ),
      );
    },
  );
  return { reader, state, primary, customerId, workspace };
}

export function flowHelperTraffic(
  target: FlowTarget,
  vnet = false,
  explicit?: string,
) {
  const row = (
    source: string,
    destination: string,
    outbound: boolean,
    port: number,
    allowed: boolean,
    rule: string,
  ) => [
    source,
    destination,
    outbound,
    !outbound,
    "T",
    port,
    allowed,
    17,
    new Date().toISOString(),
    target.managedNsgId,
    rule,
    "",
  ];
  return {
    async read(
      ...args: Parameters<ReturnType<typeof localTraffic>["reader"]["read"]>
    ) {
      const fixture = localTraffic(target);
      fixture.state.rows =
        args[1] === "inbound"
          ? [
              row(
                "203.0.113.5",
                "10.0.0.22",
                false,
                8443,
                false,
                "UserRule_nsgfw-denyall-in",
              ),
            ]
          : [
              ...(vnet
                ? [
                    row(
                      "10.0.0.22",
                      "10.0.2.7",
                      true,
                      443,
                      true,
                      "UserRule_nsgfw-inherit-out-vnet",
                    ),
                  ]
                : []),
              ...(explicit
                ? [
                    row(
                      "10.0.0.22",
                      "10.0.2.8",
                      true,
                      9443,
                      true,
                      "UserRule_" + explicit,
                    ),
                  ]
                : []),
              row(
                "10.0.0.22",
                "10.29.0.42",
                true,
                8443,
                true,
                "UserRule_nsgfw-egress-internal-v4",
              ),
              row(
                "10.0.0.22",
                "203.0.113.17",
                true,
                8443,
                true,
                "UserRule_nsgfw-inherit-out-internet",
              ),
              row(
                "10.0.0.22",
                "203.0.113.18, 203.0.113.19",
                true,
                8443,
                true,
                "UserRule_nsgfw-inherit-out-internet",
              ),
            ];
      return fixture.reader.read(...args);
    },
  };
}
