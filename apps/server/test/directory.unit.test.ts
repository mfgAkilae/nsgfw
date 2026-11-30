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

it("verifies the exact Entra user for a hand-over and distinguishes missing users from directory errors", async () => {
  const id = randomUUID();
  const transport = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ value: [] }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockResolvedValueOnce(Response.json({ value: [null] }))
    .mockResolvedValueOnce(
      Response.json(
        { error: { code: "Directory_ResultSizeLimitExceeded" } },
        { status: 400 },
      ),
    )
    .mockResolvedValueOnce(
      Response.json({ error: { code: "Request_BadRequest" } }, { status: 400 }),
    )
    .mockResolvedValueOnce(Response.json({ value: [randomUUID()] }));
  const directory = graphDirectory(() => Promise.resolve("test"), transport);
  expect(await directory.userExists?.(id)).toBe(true);
  const call = transport.mock.calls.at(0);
  if (!call) throw new Error("Expected a directory request");
  const [input, init] = call;
  const url = new URL(input instanceof Request ? input.url : input);
  expect(url.href).toBe(
    "https://graph.microsoft.com/v1.0/users/" + id + "/getMemberGroups",
  );
  expect(init?.method).toBe("POST");
  expect(init?.body).toBe(JSON.stringify({ securityEnabledOnly: true }));
  expect(init?.redirect).toBe("error");
  expect(await directory.userExists?.(id)).toBe(false);
  await expect(directory.userExists?.(id)).rejects.toThrow("unavailable");
  await expect(directory.userExists?.(id)).rejects.toThrow(
    "Invalid directory membership response",
  );
  expect(await directory.userExists?.(id)).toBe(true);
  await expect(directory.userExists?.(id)).rejects.toThrow("unavailable");
  expect(await directory.search("user", id)).toEqual([
    { id, name: id, kind: "user" },
  ]);
  expect(
    transport.mock.calls.every(
      ([input]) =>
        new URL(input instanceof Request ? input.url : input).pathname ===
        url.pathname,
    ),
  ).toBe(true);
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
