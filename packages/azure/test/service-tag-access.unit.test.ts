import { it, expect, vi } from "vitest";
import { serviceTagAccess } from "../src/service-tag-access.js";

it("reads every VNet and service-tag page and validates the snapshot before returning", async () => {
  const get = vi.fn((url: URL) => {
    const last = url.searchParams.has("page");
    const continuation = { nextLink: url.href + "&page=2" };
    if (url.pathname.endsWith("virtualNetworks"))
      return Promise.resolve(
        last
          ? { value: [{ location: "eastus" }] }
          : { value: [{ location: "WestUS" }], ...continuation },
      );
    return Promise.resolve(
      last
        ? {
            values: [
              {
                name: "Storage.EastUS",
                properties: { addressPrefixes: ["2001:db8::/64"] },
              },
            ],
          }
        : {
            values: [
              {
                name: "Internet",
                properties: { addressPrefixes: ["0.0.0.0/0"] },
              },
            ],
            ...continuation,
          },
    );
  });
  const azure = serviceTagAccess(get);
  expect(await azure.regions("subscription")).toEqual(["westus", "eastus"]);
  expect(await azure.tags("subscription", "eastus")).toHaveLength(2);
  expect(get).toHaveBeenCalledTimes(4);
});

it("rejects incomplete pages, bad prefixes and foreign continuations", async () => {
  for (const response of [
    { value: [] },
    { values: [] },
    {
      values: [
        { name: "Foo", properties: { addressPrefixes: ["ffff::/130"] } },
      ],
    },
    {
      values: [{ name: "Foo", properties: { addressPrefixes: [] } }],
      nextLink: "https://untrusted.test/other",
    },
  ]) {
    const get = vi.fn(() => Promise.resolve(response));
    await expect(serviceTagAccess(get).tags("sub", "westus")).rejects.toThrow();
    expect(get).toHaveBeenCalledTimes(1);
  }
});
