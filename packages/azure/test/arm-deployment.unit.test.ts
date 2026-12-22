import { createHttpHeaders, type HttpClient } from "@azure/core-rest-pipeline";
import { expect, it, vi } from "vitest";
import {
  armDifferences,
  armMatches,
  armWritePayload,
  deploymentArm,
} from "../src/arm-deployment.js";
import { fakeCredential } from "./inventory-fixture.js";

const id =
  "/subscriptions/00221100-0000-4000-8000-00000000f001/resourceGroups/review/providers/Microsoft.Network/networkSecurityGroups/policy";
const target = {
  kind: "nsg" as const,
  rules: [],
  tags: {},
  location: "eastus",
  flushConnection: false,
};

it("compares captured ownership markers on a recovered import", () => {
  const recoveryMarkers = {
    "nsgfw-managed-by": "instance",
    "nsgfw-version": "18",
  };
  const live = {
    id,
    tags: recoveryMarkers,
    properties: { securityRules: [], subnets: [], networkInterfaces: [] },
  };
  const ordinary = {
    kind: "adoptedNsg" as const,
    rules: [],
    subnetIds: [],
    nicIds: [],
  };
  expect(armMatches(live, ordinary)).toBe(false);
  expect(armMatches(live, { ...ordinary, recoveryMarkers })).toBe(true);
  expect(
    armMatches(
      { ...live, tags: { ...recoveryMarkers, "nsgfw-version": "19" } },
      { ...ordinary, recoveryMarkers },
    ),
  ).toBe(false);
  const cleared = { "nsgfw-managed-by": "" };
  expect(
    armMatches(
      { ...live, tags: cleared },
      { ...ordinary, recoveryMarkers: cleared },
    ),
  ).toBe(true);
});
it("requires a single resource ETag for replacement and deletion and a create-only precondition for creation", async () => {
  const sendRequest = vi.fn<HttpClient["sendRequest"]>((request) =>
    Promise.resolve({
      request,
      status: 200,
      headers: createHttpHeaders({ etag: 'W/"from-header"' }),
      bodyAsText: JSON.stringify({ id, properties: {} }),
    }),
  );
  const arm = deploymentArm(
    fakeCredential,
    { run: async (_scope, send) => (await send()).value },
    { sendRequest },
  );
  for (const etag of [
    undefined,
    null,
    "",
    "*",
    "unquoted",
    '"a", "b"',
    '"abc"\r\nX-Test: 1',
    42,
  ]) {
    const live = { id, etag, properties: {} };
    await expect(arm.write(id, live, target)).rejects.toThrow(/ETag/);
    await expect(arm.write(id, live, null)).rejects.toThrow(/ETag/);
  }
  await expect(arm.write(id, null, null)).rejects.toThrow();
  expect(sendRequest).not.toHaveBeenCalled();
  const live = await arm.get(id);
  await arm.write(id, live, target);
  await arm.write(id, live, null);
  await arm.write(id, null, target);
  expect(
    sendRequest.mock.calls
      .slice(1)
      .map(([r]) => [
        r.method,
        r.headers.get("if-match"),
        r.headers.get("if-none-match"),
      ]),
  ).toEqual([
    ["PUT", 'W/"from-header"', undefined],
    ["DELETE", 'W/"from-header"', undefined],
    ["PUT", undefined, "*"],
  ]);
});

it("allows at most one wire dispatch per unexpired permit, including credential challenges", async () => {
  const sendRequest = vi.fn<HttpClient["sendRequest"]>((request) =>
    Promise.resolve({
      request,
      status: 401,
      headers: createHttpHeaders({
        "www-authenticate": 'Bearer error="insufficient_claims", claims="e30="',
      }),
    }),
  );
  const arm = deploymentArm(
    fakeCredential,
    { run: async (_scope, send) => (await send()).value },
    { sendRequest },
  );
  await expect(
    arm.write(id, null, target, performance.now() - 1),
  ).rejects.toThrow("permit expired");
  expect(sendRequest).not.toHaveBeenCalled();
  const ready = vi.fn(() => Promise.resolve(performance.now() + 15000));
  await expect(arm.write(id, null, target, ready)).rejects.toThrow(
    "fresh permit",
  );
  expect(ready).toHaveBeenCalledTimes(1);
  expect(sendRequest).toHaveBeenCalledTimes(1);

  const unavailable = deploymentArm(
    { getToken: () => Promise.reject(new Error("Credential unavailable")) },
    { run: async (_scope, send) => (await send()).value },
    { sendRequest },
  );
  await expect(unavailable.write(id, null, target, ready)).rejects.toThrow(
    "Credential unavailable",
  );
  expect(ready).toHaveBeenCalledTimes(1);
  expect(sendRequest).toHaveBeenCalledTimes(1);
});

it.each(["networkSecurityGroups", "applicationSecurityGroups"])(
  "hands over %s through a conditional marker-only write and readback",
  async (kind) => {
    const resource = id.replace("networkSecurityGroups", kind);
    const tags = { "nsgfw-managed-by": "original", other: "preserved" };
    const writes: string[] = [];
    const arm = deploymentArm(
      fakeCredential,
      { run: async (_scope, send) => (await send()).value },
      {
        sendRequest(request) {
          if (request.method === "PATCH") {
            expect(request.headers.get("if-match")).toBe('"rev"');
            if (typeof request.body !== "string")
              throw Error("Missing marker payload");
            expect(JSON.parse(request.body)).toEqual({
              tags: { ...tags, "nsgfw-managed-by": "copy" },
            });
            tags["nsgfw-managed-by"] = "copy";
            writes.push(request.url);
          }
          return Promise.resolve({
            request,
            status: 200,
            headers: createHttpHeaders({ etag: '"rev"' }),
            bodyAsText: JSON.stringify({ id: resource, tags }),
          });
        },
      },
    );
    await expect(
      arm.handover(resource, "other", "copy", (send) => send()),
    ).rejects.toThrow("ownership");
    await expect(
      arm.handover(resource, "original", "copy", () =>
        Promise.reject(Error("fenced")),
      ),
    ).rejects.toThrow("fenced");
    expect(writes).toHaveLength(0);
    await arm.handover(resource, "original", "copy", (send) => send());
    await arm.handover(resource, "original", "copy", (send) => send());
    expect(writes).toHaveLength(1);
  },
);

it("reads a scale-set interface and refuses every write to it", async () => {
  const nic =
    "/subscriptions/00221100-0000-4000-8000-00000000f001/resourcegroups/review/providers/microsoft.compute/virtualmachinescalesets/pool/virtualmachines/0/networkinterfaces/pool-nic";
  const sendRequest = vi.fn<HttpClient["sendRequest"]>((request) =>
    Promise.resolve({
      request,
      status: 200,
      headers: createHttpHeaders({ etag: '"rev"' }),
      bodyAsText: JSON.stringify({ id: nic, properties: {} }),
    }),
  );
  const arm = deploymentArm(
    fakeCredential,
    { run: async (_scope, send) => (await send()).value },
    { sendRequest },
  );
  const live = await arm.get(nic);
  expect(live).toMatchObject({ id: nic, etag: '"rev"' });
  expect(sendRequest.mock.calls.map(([r]) => r.url)).toEqual([
    "https://management.azure.com" + nic + "?api-version=2018-10-01",
  ]);
  const membership = { kind: "nic" as const, asgs: [], managed: [] };
  await expect(arm.write(nic, live, membership)).rejects.toThrow(
    "Invalid network resource ID.",
  );
  await expect(arm.write(nic, live, null)).rejects.toThrow(
    "Invalid network resource ID.",
  );
  for (const other of [
    nic.replace("/pool-nic", "/.."),
    nic.replace(/\/networkinterfaces\/.*/, ""),
    nic + "/ipconfigurations/ip",
  ])
    await expect(arm.get(other)).rejects.toThrow(
      "Invalid network resource ID.",
    );
  expect(sendRequest).toHaveBeenCalledOnce();
});

it("reports a Managed ASG on an IPv6 IP configuration as Drift and takes only that ASG off again", () => {
  const group = (name: string) =>
    "/subscriptions/00221100-0000-4000-8000-00000000f001/resourcegroups/review/providers/microsoft.network/applicationsecuritygroups/" +
    name;
  const v4 = {
    name: "primary",
    properties: {
      privateIPAddress: "10.1.1.4",
      privateIPAddressVersion: "IPv4",
      applicationSecurityGroups: [{ id: group("batch") }],
    },
  };
  const live = {
    id: "/subscriptions/00221100-0000-4000-8000-00000000f001/resourceGroups/review/providers/Microsoft.Network/networkInterfaces/vm-web1",
    location: "westeurope",
    properties: {
      ipConfigurations: [
        v4,
        {
          name: "v6",
          properties: {
            privateIPAddress: "2001:db8::4",
            privateIPAddressVersion: "IPv6",
            applicationSecurityGroups: [
              { id: group("external") },
              { id: group("admins") },
            ],
          },
        },
      ],
    },
  };
  const deployed = {
    kind: "nic" as const,
    asgs: [group("batch")],
    managed: [group("admins"), group("batch")],
  };
  expect(armDifferences(live, deployed)).toEqual([
    {
      field: "ipv6ApplicationSecurityGroups/" + group("admins"),
      deployed: "false",
      azure: "true",
    },
  ]);
  expect(armMatches(live, deployed)).toBe(false);
  // The Overwrite expects the ASG on IPv6 and writes the Deployed state.
  expect(armMatches(live, { ...deployed, ipv6: [group("admins")] })).toBe(true);
  const payload = armWritePayload(live, deployed) as {
    properties: { ipConfigurations: unknown[] };
  };
  expect(payload.properties.ipConfigurations).toEqual([
    { ...v4, properties: { ...v4.properties } },
    {
      name: "v6",
      properties: {
        privateIPAddress: "2001:db8::4",
        privateIPAddressVersion: "IPv6",
        applicationSecurityGroups: [{ id: group("external") }],
      },
    },
  ]);
  expect(
    armMatches(
      { ...live, properties: { ...live.properties, ...payload.properties } },
      deployed,
    ),
  ).toBe(true);
});

it("writes Managed ASG membership on the IPv4 IP configurations only and sends IPv6 back unchanged", () => {
  const nic =
    "/subscriptions/00221100-0000-4000-8000-00000000f001/resourceGroups/review/providers/Microsoft.Network/networkInterfaces/vm-web1";
  const group = (name: string) =>
    "/subscriptions/00221100-0000-4000-8000-00000000f001/resourcegroups/review/providers/microsoft.network/applicationsecuritygroups/" +
    name;
  const ipv6 = {
    name: "v6",
    properties: {
      privateIPAddress: "2001:db8::4",
      privateIPAddressVersion: "IPv6",
      applicationSecurityGroups: [{ id: group("external") }],
    },
  };
  const live = {
    id: nic,
    etag: '"nic"',
    location: "westeurope",
    tags: { owner: "team" },
    properties: {
      provisioningState: "Succeeded",
      ipConfigurations: [
        {
          name: "primary",
          properties: {
            privateIPAddress: "10.1.1.4",
            privateIPAddressVersion: "IPv4",
            applicationSecurityGroups: [
              { id: group("external") },
              { id: group("batch") },
            ],
          },
        },
        {
          name: "secondary",
          properties: {
            privateIPAddress: "10.1.1.5",
            applicationSecurityGroups: [{ id: group("batch") }],
          },
        },
        ipv6,
      ],
    },
  };
  const target = {
    kind: "nic" as const,
    asgs: [group("admins")],
    managed: [group("admins"), group("batch")],
  };
  expect(armMatches(live, target)).toBe(false);
  expect(armMatches(live, { ...target, asgs: [group("batch")] })).toBe(true);
  const payload = armWritePayload(live, target) as {
    properties: { ipConfigurations: unknown[] };
  };
  expect(payload.properties.ipConfigurations).toEqual([
    {
      name: "primary",
      properties: {
        privateIPAddress: "10.1.1.4",
        privateIPAddressVersion: "IPv4",
        applicationSecurityGroups: [
          { id: group("external") },
          { id: group("admins") },
        ],
      },
    },
    {
      name: "secondary",
      properties: {
        privateIPAddress: "10.1.1.5",
        applicationSecurityGroups: [{ id: group("admins") }],
      },
    },
    ipv6,
  ]);
  expect(payload).toMatchObject({ tags: { owner: "team" } });
  expect(
    armMatches(
      { ...live, properties: { ...live.properties, ...payload.properties } },
      target,
    ),
  ).toBe(true);
  expect(
    armWritePayload(null, {
      kind: "asg",
      location: "westeurope",
      tags: { "nsgfw-managed-by": "instance" },
    }),
  ).toEqual({
    location: "westeurope",
    tags: { "nsgfw-managed-by": "instance" },
    properties: {},
  });
});

it("expects an ASG adopted in place untagged when its baseline holds a null marker", () => {
  const asg = (tags: Record<string, string>) => ({
    id: "/subscriptions/00221100-0000-4000-8000-00000000f001/resourceGroups/review/providers/Microsoft.Network/applicationSecurityGroups/legacy",
    location: "eastus",
    tags,
    properties: { provisioningState: "Succeeded" },
  });
  const baseline = {
    kind: "asg" as const,
    location: "eastus",
    tags: { "nsgfw-managed-by": null },
  };
  expect(armMatches(asg({ team: "legacy" }), baseline)).toBe(true);
  // An empty value names no Instance.
  expect(armMatches(asg({ "nsgfw-managed-by": "" }), baseline)).toBe(true);
  expect(
    armDifferences(asg({ "nsgfw-managed-by": "" }), {
      ...baseline,
      tags: { "nsgfw-managed-by": "instance" },
    }),
  ).toEqual([
    { field: "tags/nsgfw-managed-by", deployed: '"instance"', azure: '""' },
  ]);
  expect(
    armMatches(
      asg({ team: "legacy", "nsgfw-managed-by": "another-instance" }),
      baseline,
    ),
  ).toBe(false);
  expect(
    armMatches(asg({ "nsgfw-managed-by": "instance" }), {
      ...baseline,
      tags: { "nsgfw-managed-by": "instance" },
    }),
  ).toBe(true);
});
