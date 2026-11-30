import type { DirectoryPrincipal, PrincipalKind } from "@nsgfw/model/access";

export interface Directory {
  groups: (id: string, kind?: "user" | "servicePrincipal") => Promise<string[]>;
  search(kind: PrincipalKind, query: string): Promise<DirectoryPrincipal[]>;
  userExists?(id: string): Promise<boolean>;
}
const graph = "https://graph.microsoft.com";
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
interface DirectoryObject {
  id?: unknown;
  displayName?: unknown;
  visibility?: unknown;
  securityEnabled?: unknown;
}

export function graphDirectory(
  token: () => Promise<string>,
  transport = fetch,
): Directory {
  async function page(url: URL, bearer: string, signal: AbortSignal) {
    const response = await transport(url, {
      redirect: "error",
      signal,
      headers: {
        Authorization: "Bearer " + bearer,
        ConsistencyLevel: "eventual",
      },
    });
    if (!response.ok) throw new Error("Directory lookup unavailable");
    const result = (await response.json()) as {
      value?: unknown;
      "@odata.count"?: unknown;
      "@odata.nextLink"?: unknown;
    };
    if (!Array.isArray(result.value)) throw new Error("Invalid directory page");
    const rows = result.value as (DirectoryObject | null)[];
    if (rows.some((r) => typeof r?.id !== "string" || !uuid.test(r.id)))
      throw new Error("Invalid directory ID");
    return {
      rows: rows as DirectoryObject[],
      next: result["@odata.nextLink"],
      count: result["@odata.count"],
    };
  }
  async function userExists(id: string) {
    if (!uuid.test(id)) return false;
    // This typed Graph operation supports the installer's app-only basic-user and group-member grants.
    const url = new URL("/v1.0/users/" + id + "/getMemberGroups", graph);
    const response = await transport(url, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + (await token()),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ securityEnabledOnly: true }),
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (response.status === 404) return false;
    if (response.status === 400) {
      // Graph resolved this user but cannot return more than 11,000 memberships.
      const failure = (await response.json()) as { error?: { code?: unknown } };
      if (failure.error?.code === "Directory_ResultSizeLimitExceeded")
        return true;
    }
    if (response.status !== 200)
      throw new Error("Directory lookup unavailable");
    const result = (await response.json()) as { value?: unknown };
    if (
      !Array.isArray(result.value) ||
      !result.value.every(
        (group: unknown) => typeof group === "string" && uuid.test(group),
      )
    )
      throw new Error("Invalid directory membership response");
    return true;
  }
  return {
    async groups(userId, kind = "user") {
      if (!uuid.test(userId)) throw new Error("Invalid Entra user ID");
      const path =
        "/v1.0/" +
        (kind === "user" ? "users" : "servicePrincipals") +
        "/" +
        userId +
        "/transitiveMemberOf/microsoft.graph.group";
      let url = new URL(path, graph);
      url.search = new URLSearchParams({
        $select: "id,visibility,securityEnabled",
        $count: "true",
      }).toString();
      const groups = new Set<string>(),
        seen = new Set<string>(),
        visited = new Set<string>();
      let expected: number | undefined;
      const bearer = await token(),
        signal = AbortSignal.timeout(10000);
      while (!visited.has(url.href) && visited.size < 1000) {
        visited.add(url.href);
        const { rows, next, count } = await page(url, bearer, signal);
        if (count !== undefined) {
          if (
            typeof count !== "number" ||
            !Number.isSafeInteger(count) ||
            count < 0 ||
            (expected !== undefined && count !== expected)
          )
            break;
          expected = count;
        }
        for (const row of rows) {
          const id = (row.id as string).toLowerCase();
          if (seen.has(id)) throw new Error("Duplicate directory membership");
          seen.add(id);
          // Security groups can legitimately have null visibility. The boolean
          // distinguishes a readable group from a limited-information row.
          if (typeof row.securityEnabled !== "boolean") continue;
          if (
            row.visibility === null ||
            row.visibility === "Public" ||
            row.visibility === "Private"
          )
            groups.add(id);
        }
        if (next === undefined) {
          if (expected !== undefined && expected !== seen.size) break;
          return [...groups];
        }
        if (typeof next !== "string" || !next) break;
        url = new URL(next);
        if (
          url.origin !== graph ||
          url.username ||
          url.password ||
          url.pathname !== path
        )
          break;
      }
      throw new Error("Incomplete directory membership");
    },
    userExists,
    async search(kind, query) {
      if (kind === "user" && uuid.test(query)) {
        return (await userExists(query))
          ? [{ id: query, name: query, kind }]
          : [];
      }
      const url = new URL(
        "/v1.0/" +
          {
            user: "users",
            group: "groups",
            servicePrincipal: "servicePrincipals",
          }[kind],
        graph,
      );
      url.search = new URLSearchParams({
        $select:
          kind === "group" ? "id,displayName,visibility" : "id,displayName",
        $filter:
          "startswith(displayName,'" + query.replaceAll("'", "''") + "')",
        $top: "20",
      }).toString();
      const { rows } = await page(
        url,
        await token(),
        AbortSignal.timeout(5000),
      );
      return rows
        .filter((row) => row.visibility !== "HiddenMembership")
        .map((row) => ({
          id: row.id as string,
          name:
            typeof row.displayName === "string"
              ? row.displayName
              : (row.id as string),
          kind,
        }));
    },
  };
}
