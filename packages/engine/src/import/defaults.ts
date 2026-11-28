import type { ZoneSettings } from "@nsgfw/model";
import { contains, isPrefix } from "./addresses.js";
import type { LegacyRule } from "./types.js";
import type { ServiceMatch } from "../types.js";
import { portRanges } from "../packing.js";

export function allPorts(ports: ServiceMatch["destinationPorts"]) {
  let next = 0;
  for (const { from, to } of [...portRanges(ports)].sort(
    (a, b) => a.from - b.from,
  )) {
    if (from > next) return false;
    next = Math.max(next, to + 1);
  }
  return next === 65536;
}

export function inheritedDefaults(
  rules: readonly LegacyRule[],
  own: readonly string[],
  preserve: boolean,
): ZoneSettings["inheritedDefaults"] {
  const full = rules.filter(
    (r) =>
      r.protocol === "*" &&
      allPorts(r.sourcePorts) &&
      allPorts(r.destinationPorts),
  );
  function applies(direction: LegacyRule["direction"], tag: string) {
    if (!preserve) return false;
    // The tag's expansion is unknown. A row can exhaust the far side only
    // with the tag itself, a wildcard or the whole address family. Several
    // such rows may jointly shadow the default on disjoint own-side prefixes.
    return own.some((prefix) => {
      const covered: string[] = [];
      const universe = prefix.includes(":") ? "::/0" : "0.0.0.0/0";
      for (const r of full) {
        if (r.direction !== direction) continue;
        const [near, far] =
          direction === "inbound"
            ? [r.destination, r.source]
            : [r.source, r.destination];
        if (
          !far.includes("*") &&
          !far.some((v) => v.toLowerCase() === tag) &&
          !contains(far.filter(isPrefix), [universe])
        )
          continue;
        if (
          near.includes("*") ||
          near.some((v) => v.toLowerCase() === "virtualnetwork")
        )
          return false;
        covered.push(...near.filter(isPrefix));
      }
      return !contains(covered, [prefix]);
    });
  }
  return {
    inboundFromVirtualNetwork: applies("inbound", "virtualnetwork"),
    outboundToVirtualNetwork: applies("outbound", "virtualnetwork"),
    outboundToInternet: applies("outbound", "internet"),
  };
}
