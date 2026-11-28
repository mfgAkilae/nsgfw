// Both Resource Manager lists can span pages. Stage and validate all pages
// before returning a snapshot to the worker.
import { isIP } from "node:net";

const arm = "https://management.azure.com";
export interface TagList {
  name: string;
  prefixes: string[];
}
export interface ServiceTagAccess {
  regions(subscription: string): Promise<string[]>;
  tags(subscription: string, region: string): Promise<TagList[]>;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid ARM resource.");
  return value as Record<string, unknown>;
}
function prefix(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const [ip, bits, ...extra] = value.split("/");
  const family = ip && isIP(ip);
  return Boolean(
    family &&
    !extra.length &&
    bits !== undefined &&
    /^\d+$/.test(bits) &&
    Number(bits) <= (family === 4 ? 32 : 128),
  );
}
export function serviceTagAccess(
  get: (url: URL) => Promise<Record<string, unknown>>,
): ServiceTagAccess {
  async function* pages(path: string, key: "values" | "value") {
    const seen = new Set<string>();
    let url = new URL(path + "?api-version=2025-09-01", arm);
    for (;;) {
      if (
        url.origin !== arm ||
        url.username ||
        url.password ||
        url.pathname.toLowerCase() !== path.toLowerCase() ||
        seen.has(url.href)
      )
        throw new Error("Invalid ARM continuation.");
      seen.add(url.href);
      const page = await get(url);
      const rows = page[key];
      if (!Array.isArray(rows)) throw new Error("Incomplete ARM page.");
      for (const row of rows) yield object(row);
      if (page.nextLink == null) return;
      if (typeof page.nextLink !== "string" || !page.nextLink)
        throw new Error("Invalid ARM continuation.");
      url = new URL(page.nextLink, arm);
    }
  }
  return {
    async regions(subscription) {
      const result = new Set<string>();
      for await (const row of pages(
        "/subscriptions/" +
          encodeURIComponent(subscription) +
          "/providers/Microsoft.Network/virtualNetworks",
        "value",
      )) {
        if (
          typeof row.location !== "string" ||
          !/^[a-z0-9]+$/i.test(row.location)
        )
          throw new Error("Missing VNet region.");
        result.add(row.location.toLowerCase());
      }
      return [...result];
    },
    async tags(subscription, region) {
      const result: TagList[] = [];
      for await (const row of pages(
        "/subscriptions/" +
          encodeURIComponent(subscription) +
          "/providers/Microsoft.Network/locations/" +
          encodeURIComponent(region) +
          "/serviceTags",
        "values",
      )) {
        const prefixes = object(row.properties).addressPrefixes;
        if (
          typeof row.name !== "string" ||
          !/^[A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z0-9]+)*$/.test(row.name) ||
          !Array.isArray(prefixes) ||
          !prefixes.every(prefix)
        )
          throw new Error("Incomplete service tag.");
        result.push({ name: row.name, prefixes });
      }
      if (
        !result.length ||
        new Set(result.map((t) => t.name)).size !== result.length
      )
        throw new Error("Invalid regional catalog.");
      return result;
    },
  };
}
