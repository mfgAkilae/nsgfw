import { expect, it } from "vitest";
import { localTraffic } from "./traffic-fixture.js";
const sub = "11111111-1111-4111-8111-111111111111";
const target = {
  subnetId:
    "/subscriptions/" +
    sub +
    "/resourceGroups/blue/providers/Microsoft.Network/virtualNetworks/v/subnets/web",
  managedNsgId: "nsg",
};

it("queries only the observed workspace, flow log, subscription, subnet, direction and time window with the tool identity", async () => {
  const { reader, state, primary, customerId } = localTraffic(target);
  state.rows.push([
    ...primary.slice(0, 8),
    "2026-11-02T03:00:00.000Z",
    sub + "/test/nic-acl",
    "Separate",
    "",
  ]);
  state.multiNic = true;
  const result = await reader.read(target, "inbound", 7);
  expect(state.graphQuery).toContain("ComputeResources");
  expect(result).toMatchObject({
    status: "ready",
    newest: "2026-11-02T03:00:00.000Z",
    intervals: [10],
    filtered: false,
    rows: [
      { count: 17, layer: "nic", interfaces: ["tap-extra", "tap"] },
      { aclRule: "UserRule_test" },
    ],
  });
  expect(state.calls[0]).toMatchObject({
    url:
      "https://api.loganalytics.azure.com/v1/workspaces/" +
      customerId +
      "/query",
    body: { timespan: "P7D" },
    auth: "Bearer fixture-only",
    prefer: "wait=20, include-permissions=true",
  });
  expect(state.scopes).toEqual(["https://api.loganalytics.io/.default"]);
  for (const needle of [
    "NTANetAnalytics",
    "SubType",
    "FlowEndTime",
    'DestSubscription =~ "' + sub + '"',
    'DestSubnet =~ "blue/v/web"',
    "destinationHere and FlowDirection",
    "test/local/capture",
  ])
    expect(state.calls[0]?.body.query).toContain(needle);
  await reader.read(target, "outbound", 30);
  expect(state.calls[1]?.body.query).toContain("sourceHere and FlowDirection");
});
it("requires a complete successful query to report an empty window and respects disabled subnet overrides", async () => {
  const { reader, state, workspace } = localTraffic(target);
  const read = () => reader.read(target, "inbound", 1);
  state.override = true;
  expect(await read()).toEqual({ status: "unconfigured" });
  expect(state.calls).toHaveLength(0);
  state.override = false;
  state.nicOverride = true;
  expect(await read()).toEqual({ status: "unconfigured" });
  state.nicOverride = false;
  state.missingWatcher = true;
  expect(await read()).toEqual({ status: "noAccess" });
  state.missingWatcher = false;
  state.deniedLookup = true;
  expect(await read()).toEqual({ status: "noAccess" });
  state.deniedLookup = false;
  state.rows = [];
  expect(await read()).toEqual({ status: "noAccess" });
  state.permissions = { dataSources: [{ resourceId: workspace + "-other" }] };
  expect(await read()).toEqual({ status: "noAccess" });
  state.permissions = {
    dataSources: [
      { resourceId: workspace, denyTables: ["Tables.ntanetanalytics"] },
    ],
  };
  expect(await read()).toEqual({ status: "noAccess" });
  state.permissions = { dataSources: [{ resourceId: workspace }] };
  expect(await read()).toMatchObject({
    status: "ready",
    newest: null,
    rows: [],
  });
  state.status = 403;
  expect(await read()).toEqual({ status: "noAccess" });
  state.status = 429;
  expect(await read()).toEqual({ status: "busy" });
  state.status = 200;
  state.partial = "InsufficientAccessError";
  expect(await read()).toEqual({ status: "noAccess" });
  state.partial = "QueryExecutionError";
  expect(await read()).toEqual({ status: "unavailable" });
  state.partial = "";
  state.rows = [["malformed"]];
  expect(await read()).toEqual({ status: "unavailable" });
});
