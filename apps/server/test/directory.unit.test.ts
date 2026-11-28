import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { graphDirectory } from "../src/directory.js";
it.each([
  ["user", "users"],
  ["servicePrincipal", "servicePrincipals"],
] as const)(
  "collects all transitive group pages for a %s and excludes hidden and unreadable groups",
  async (kind, collection) => {
    const user = randomUUID(),
      group = randomUUID(),
      nested = randomUUID();
    const path =
      "https://graph.microsoft.com/v1.0/" +
      collection +
      "/" +
      user +
      "/transitiveMemberOf/microsoft.graph.group";
    const fetchPage = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          "@odata.count": 4,
          value: [
            { id: group, visibility: "Private", securityEnabled: true },
            {
              id: randomUUID(),
              visibility: "HiddenMembership",
              securityEnabled: false,
            },
          ],
          "@odata.nextLink": path + "?$skiptoken=two",
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          value: [
            { id: nested, visibility: null, securityEnabled: true },
            { id: randomUUID(), visibility: null, securityEnabled: null },
          ],
        }),
      );
    const directory = graphDirectory(
      () => Promise.resolve("test-token"),
      fetchPage,
    );
    expect(await directory.groups(user, kind)).toEqual([group, nested]);
    expect(fetchPage).toHaveBeenCalledTimes(2);
  },
);
it("searches users and groups by a quoted display-name prefix with object ID fallback", async () => {
  const id = randomUUID(),
    pages = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ value: [{ id, displayName: "O'Neil" }] }),
      )
      .mockResolvedValueOnce(
        Response.json({
          value: [{ id, displayName: null, visibility: "Private" }],
        }),
      );
  const directory = graphDirectory(() => Promise.resolve("test"), pages);
  expect(await directory.search("user", "O'N")).toEqual([
    { id, kind: "user", name: "O'Neil" },
  ]);
  expect(await directory.search("group", "Net")).toEqual([
    { id, kind: "group", name: id },
  ]);
  const urls = pages.mock.calls.map(
    ([input]) => new URL(input instanceof Request ? input.url : input),
  );
  expect(urls.map((url) => url.pathname)).toEqual([
    "/v1.0/users",
    "/v1.0/groups",
  ]);
  expect(urls[0]?.searchParams.get("$filter")).toBe(
    "startswith(displayName,'O''N')",
  );
});

it("fails the entire lookup after a partial reply, malformed group, loop or foreign continuation", async () => {
  const user = randomUUID(),
    group = randomUUID();
  const path =
    "https://graph.microsoft.com/v1.0/users/" +
    user +
    "/transitiveMemberOf/microsoft.graph.group";
  for (const next of [
    path + "?$skiptoken=two",
    "https://other.example.test/two",
  ]) {
    const fetchPage = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          value: [{ id: group, visibility: "Public" }],
          "@odata.nextLink": next,
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 403 }));
    await expect(
      graphDirectory(() => Promise.resolve("test"), fetchPage).groups(user),
    ).rejects.toThrow();
    expect(fetchPage.mock.calls.length).toBe(next.startsWith(path) ? 2 : 1);
  }
  for (const value of [
    { value: [{ id: "" }] },
    { value: [], "@odata.count": 2 },
    { value: [], "@odata.nextLink": path },
  ]) {
    const fetchPage = vi
      .fn<typeof fetch>()
      .mockImplementation(() => Promise.resolve(Response.json(value)));
    await expect(
      graphDirectory(() => Promise.resolve("test"), fetchPage).groups(user),
    ).rejects.toThrow();
    expect(fetchPage.mock.calls.length).toBeLessThanOrEqual(2);
  }
});
