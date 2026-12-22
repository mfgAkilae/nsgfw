import type { FlowTarget } from "@nsgfw/model";
import {
  trafficAnalytics,
  trafficRuleHits,
} from "../dist/traffic-analytics.js";
import { AzureReadError } from "../dist/read.js";

const customerId = "22222222-2222-4222-8222-222222222222";
export function localTraffic(target: FlowTarget) {
  const sub = target.subnetId.split("/")[2] ?? "";
  const base = "/subscriptions/" + sub + "/resourceGroups/test/providers/";
  const watcher = base + "Microsoft.Network/networkWatchers/local";
  const workspace = base + "Microsoft.OperationalInsights/workspaces/telemetry";
  const secondary = workspace + "-secondary";
  const secondaryId = "33333333-3333-4333-8333-333333333333";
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
    secondWorkspace: false,
    recordTypes: undefined as string | undefined,
    hitRows: [] as unknown[][],
    multiNic: false,
    /** References in the subnet's ipConfigurations besides its NICs. */
    references: [] as string[],
    /** Errors of single ARM reads, by lower-case path. */
    failures: new Map<string, Error>(),
    graphQuery: "",
    missingWatcher: false,
  };
  function lookup(url: URL, query?: object) {
    const path = url.pathname.toLowerCase();
    const failure = state.failures.get(path);
    if (failure) throw failure;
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
    if (path === target.subnetId.toLowerCase() + "-other")
      return { properties: {} };
    if (path === target.subnetId.toLowerCase())
      return {
        properties: {
          ipConfigurations: [
            { id: nic + "/ipConfigurations/test" },
            ...(state.multiNic
              ? [{ id: nic + "-extra/ipConfigurations/other" }]
              : []),
            ...state.references.map((id) => ({ id })),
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
          recordTypes: state.recordTypes,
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
          : state.secondWorkspace
            ? [
                log,
                {
                  ...log,
                  id: watcher + "/flowLogs/tap",
                  properties: {
                    ...log.properties,
                    targetResourceId: nic,
                    flowAnalyticsConfiguration: {
                      networkWatcherFlowAnalyticsConfiguration: {
                        enabled: true,
                        workspaceResourceId: secondary,
                      },
                    },
                  },
                },
              ]
            : state.override || state.nicOverride
              ? [
                  log,
                  {
                    ...log,
                    id: watcher + "/flowLogs/sub",
                    properties: {
                      ...log.properties,
                      targetResourceId: state.nicOverride
                        ? nic
                        : target.subnetId,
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
    if (path === secondary.toLowerCase())
      return { properties: { customerId: secondaryId } };
    if (path === workspace.toLowerCase()) {
      if (state.deniedLookup) throw new AzureReadError(403);
      return { properties: { customerId } };
    }
    throw new Error("Unexpected local ARM request " + url.pathname);
  }
  const credential: Parameters<typeof trafficAnalytics>[0] = {
    getToken: (scope) => {
      state.scopes.push(scope);
      return Promise.resolve({ token: "fixture-only", expiresOnTimestamp: 1 });
    },
  };
  const read: Parameters<typeof trafficAnalytics>[1] = (url, query) =>
    new Promise((resolve) => {
      resolve(lookup(url, query));
    });
  const send: typeof fetch = (url, init) => {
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
    const hits = state.calls
      .at(-1)
      ?.body.query.includes("summarize count=sum(hits)");
    return Promise.resolve(
      Response.json(
        {
          tables: [
            {
              name: "PrimaryResult",
              columns: (hits
                ? [
                    "group",
                    "aclRule",
                    "count",
                    "oldest",
                    "newest",
                    "workspace",
                    "intervalStart",
                    "intervalEnd",
                    "incomplete",
                  ]
                : columns
              ).map((name) => ({ name })),
              rows: hits ? state.hitRows : state.rows,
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
          headers: state.retryAfter ? { "Retry-After": state.retryAfter } : {},
        },
      ),
    );
  };
  return {
    reader: trafficAnalytics(credential, read, send),
    hits: trafficRuleHits(credential, read, send),
    state,
    primary,
    customerId,
    workspace,
    secondary,
    secondaryId,
  };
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
