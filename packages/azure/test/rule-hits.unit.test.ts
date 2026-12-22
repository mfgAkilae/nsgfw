import { expect, it } from "vitest";
import { AzureReadDeferred } from "@nsgfw/model/inventory";
import { AzureReadError } from "../dist/read.js";
import { localTraffic } from "./traffic-fixture.js";

const sub = "11111111-1111-4111-8111-111111111111";
const base =
  "/subscriptions/" + sub + "/resourcegroups/test/providers/microsoft.network";
const target = {
  subnetId: base + "/virtualnetworks/estate/subnets/web",
  managedNsgId: base + "/networksecuritygroups/nsg",
};
const now = new Date("2026-11-28T10:00:00Z");
const seen = "2026-11-27T10:00:00.000Z";

it("queries two workspaces once, preserves NSG identity and requires evidence for an empty branch", async () => {
  const fixture = localTraffic(target);
  fixture.state.secondWorkspace = true;
  // Use two NICs so the VNet log still applies to the NIC without an override.
  fixture.state.multiNic = true;
  const workspace = fixture.workspace.toLowerCase();
  fixture.state.hitRows = [
    [
      sub + "/test/nsg",
      "userrule_test",
      17,
      seen,
      seen,
      workspace,
      seen,
      seen,
      0,
    ],
  ];
  await expect(fixture.hits([target], 7, now)).rejects.toMatchObject({
    status: 403,
  });
  expect(fixture.state.calls).toHaveLength(1);
  const [call] = fixture.state.calls;
  expect(call?.body).toMatchObject({
    timespan: "2026-11-21T10:00:00.000Z/2026-11-28T10:00:00.000Z",
  });
  for (const fragment of [
    'workspace("' + fixture.customerId + '").NTANetAnalytics',
    'workspace("' + fixture.secondaryId + '").NTANetAnalytics',
    'FlowLogResourceId in~ ("test/local/capture")',
    'FlowLogResourceId in~ ("test/local/tap")',
    'AclGroup in~ ("' + sub + '/test/nsg"',
    "summarize count=sum(hits)",
  ])
    expect(call?.body.query).toContain(fragment);
  expect(call?.prefer).toContain("include-permissions=true");

  fixture.state.permissions = {
    dataSources: [
      { resourceId: workspace },
      { resourceId: fixture.secondary, denyTables: ["Tables.NTANetAnalytics"] },
    ],
  };
  await expect(fixture.hits([target], 7, now)).rejects.toMatchObject({
    status: 403,
  });
  fixture.state.permissions = {
    dataSources: [{ resourceId: workspace }, { resourceId: fixture.secondary }],
  };
  await expect(fixture.hits([target], 7, now)).resolves.toEqual({
    completeGroups: [target.managedNsgId],
    rows: [
      {
        workspace,
        intervalStart: seen,
        intervalEnd: seen,
        aclGroup: target.managedNsgId,
        aclRule: "userrule_test",
        count: 17,
        oldest: seen,
        newest: seen,
      },
    ],
  });
  fixture.state.recordTypes = "D";
  await expect(fixture.hits([target], 7, now)).resolves.toMatchObject({
    completeGroups: [],
    rows: [{ count: 17 }],
  });
  fixture.state.recordTypes = "B, C,E,D";
  await expect(fixture.hits([target], 7, now)).resolves.toMatchObject({
    completeGroups: [target.managedNsgId],
    rows: [{ count: 17 }],
  });
  fixture.state.status = 503;
  fixture.state.retryAfter = "7200";
  await expect(fixture.hits([target], 7, now)).rejects.toMatchObject({
    retryMs: 7200000,
  });
  fixture.state.status = 200;
  fixture.state.partial = "InsufficientAccess";
  await expect(fixture.hits([target], 7, now)).rejects.toMatchObject({
    status: 403,
  });
  fixture.state.partial = "";
  fixture.state.hitRows = [];
  await expect(fixture.hits([target], 7, now)).resolves.toMatchObject({
    rows: [],
  });
});

it("reads flows and hits of a subnet that also holds load balancer and gateway addresses", async () => {
  const fixture = localTraffic(target);
  const network = target.subnetId.split("/virtualnetworks/")[0] ?? "";
  fixture.state.references = [
    network + "/loadBalancers/internal/frontendIPConfigurations/web",
    network + "/applicationGateways/edge/gatewayIPConfigurations/main",
    network + "/virtualNetworkGateways/vpn/ipConfigurations/default",
  ];
  fixture.state.hitRows = [
    [
      sub + "/test/nsg",
      "userrule_test",
      17,
      seen,
      seen,
      fixture.workspace.toLowerCase(),
      seen,
      seen,
      0,
    ],
  ];
  await expect(
    fixture.reader.read(target, "inbound", 7),
  ).resolves.toMatchObject({ status: "ready", filtered: false });
  await expect(fixture.hits([target], 7, now)).resolves.toMatchObject({
    completeGroups: [target.managedNsgId],
    rows: [{ count: 17 }],
  });

  // The NIC has its own log with Traffic Analytics off. The other addresses
  // still depend on the VNet's log.
  fixture.state.nicOverride = true;
  await expect(fixture.hits([target], 7, now)).resolves.toMatchObject({
    completeGroups: [],
    rows: [{ count: 17 }],
  });

  fixture.state.references = [network + "/networkInterfaces/broken"];
  await expect(
    fixture.reader.read(target, "inbound", 7),
  ).resolves.toMatchObject({ status: "unavailable" });
  await expect(fixture.hits([target], 7, now)).rejects.toThrow(
    "Invalid NIC reference.",
  );
});

it("measures the other Zones when one Zone cannot be read", async () => {
  const fixture = localTraffic(target);
  const other = {
    subnetId: target.subnetId + "-other",
    managedNsgId: target.managedNsgId + "-other",
  };
  fixture.state.hitRows = [
    [
      sub + "/test/nsg",
      "userrule_test",
      17,
      seen,
      seen,
      fixture.workspace.toLowerCase(),
      seen,
      seen,
      0,
    ],
  ];
  const read = () => fixture.hits([other, target], 7, now);
  await expect(read()).resolves.toMatchObject({
    completeGroups: [other.managedNsgId, target.managedNsgId],
    rows: [{ count: 17 }],
  });

  // A deleted subnet or a missing role stays until a person acts.
  for (const status of [404, 403]) {
    fixture.state.failures.set(other.subnetId, new AzureReadError(status));
    await expect(read()).resolves.toMatchObject({
      completeGroups: [target.managedNsgId],
      rows: [{ count: 17 }],
    });
  }

  // These can pass by themselves, so the caller keeps its last measurement.
  for (const error of [
    new AzureReadDeferred("Azure read failed.", 7200000),
    new AzureReadError(429),
    new AzureReadError(500),
    new Error("timed out"),
  ]) {
    fixture.state.failures.set(other.subnetId, error);
    await expect(read()).rejects.toBe(error);
  }

  const lost = new AzureReadError(404);
  fixture.state.failures.set(other.subnetId, lost);
  fixture.state.failures.set(target.subnetId, lost);
  await expect(read()).rejects.toBe(lost);
});
