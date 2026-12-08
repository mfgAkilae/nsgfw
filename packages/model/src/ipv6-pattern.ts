import { z } from "zod";

// Zod checks IPv6 with the URL parser, which accepts a dotted IPv4 tail
// (RFC 4291 section 2.2, for example ::ffff:10.0.0.5), but publishes a
// hex-only regex in the JSON Schema. The OpenAPI document then rejects values
// the API accepts, stores verbatim and returns. Publish the same set: Zod's
// hex forms, or up to six 16-bit pieces followed by the IPv4 tail.
const h16 = "[0-9a-fA-F]{1,4}";
const octet = "(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])";
const ipv4Tail = `(?:${octet}\\.){3}${octet}`;
const tails = [`(?:${h16}:){6}${ipv4Tail}`];
for (let before = 0; before <= 5; before++)
  for (let after = 0; before + after <= 5; after++)
    tails.push(
      (before ? `(?:${h16}:){${String(before - 1)}}${h16}` : "") +
        "::" +
        (after ? `(?:${h16}:){${String(after)}}` : "") +
        ipv4Tail,
    );
const hex = z.ipv6()._zod.def.pattern?.source.slice(1, -1) ?? "";
const address = `(?:${hex}|${tails.join("|")})`;
const bits = "(?:12[0-8]|1[01][0-9]|[1-9]?[0-9])";

export const ipv6 = () => z.ipv6().meta({ pattern: `^${address}$` });
export const cidrv6 = () =>
  z.cidrv6().meta({ pattern: `^${address}\\/${bits}$` });
