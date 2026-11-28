import { createHttpHeaders, type HttpClient } from "@azure/core-rest-pipeline";
import { expect, it, vi } from "vitest";
import { deploymentArm } from "../src/arm-deployment.js";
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
