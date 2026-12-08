import { expect, it } from "vitest";
import { ruleBaseFields } from "../src/schemas.js";

// Zod checks IPv6 with the URL parser, which accepts the dotted IPv4 tail of
// RFC 4291 section 2.2, but publishes a hex-only regex in the JSON Schema. The
// API stores and returns such values verbatim, and GET /api/rule-base then
// answers objects that the published OpenAPI schema rejects.
it("publishes IPv6 patterns that accept the stored dotted IPv4 tail", () => {
  const addresses = ruleBaseFields.shape.addresses.element;
  const zones = ruleBaseFields.shape.zones.element;
  const cidr = {
    kind: "cidr",
    id: "c",
    name: "c",
    prefix: "::ffff:10.0.0.0/104",
  };
  const ip = { kind: "ip", id: "i", name: "i", address: "::ffff:10.0.0.5" };
  expect(addresses.safeParse(cidr).success).toBe(true);
  expect(addresses.safeParse(ip).success).toBe(true);
  const published = (schema: unknown, field: string): string[] => {
    if (!schema || typeof schema !== "object") return [];
    const node = schema as Record<string, unknown>;
    const own = (
      node.properties as
        | Record<
            string,
            {
              anyOf?: { pattern?: string }[];
              items?: { anyOf?: { pattern?: string }[] };
            }
          >
        | undefined
    )?.[field];
    return [
      ...(own?.anyOf ?? own?.items?.anyOf ?? []).flatMap((branch) =>
        branch.pattern ? [branch.pattern] : [],
      ),
      ...Object.values(node).flatMap((value) => published(value, field)),
    ];
  };
  const matches = (patterns: string[], value: string) =>
    patterns.some((pattern) => new RegExp(pattern, "u").test(value));
  const json = addresses.toJSONSchema();
  // The published patterns exist and take plain hex IPv6.
  expect(matches(published(json, "prefix"), "2001:db8::/32")).toBe(true);
  expect(matches(published(json, "address"), "2001:db8::1")).toBe(true);
  expect({
    prefix: matches(published(json, "prefix"), cidr.prefix),
    address: matches(published(json, "address"), ip.address),
    extraPrefixes: matches(
      published(zones.toJSONSchema({ io: "input" }), "prefixes"),
      "::ffff:10.0.0.0/104",
    ),
  }).toEqual({ prefix: true, address: true, extraPrefixes: true });
});
