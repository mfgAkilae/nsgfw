import type { Zone } from "@nsgfw/model";
import { overlaps, rangeReader } from "./prefixes.js";

/** The caller supplies only Zones the reader may inspect, with pinned subnet prefixes. */
export function extraPrefixWarnings(zone: Zone, readable: readonly Zone[]) {
  const read = rangeReader();
  const warnings: {
    kind: "subnet" | "shared";
    prefix: string;
    zone: string;
    otherPrefix: string;
  }[] = [];
  for (const prefix of new Set(zone.settings.extraPrefixes)) {
    const range = read(prefix);
    for (const other of readable) {
      if (other.id === zone.id) continue;
      for (const otherPrefix of new Set(other.prefixes)) {
        if (overlaps(range, read(otherPrefix)))
          warnings.push({
            kind: "subnet",
            prefix,
            zone: other.name,
            otherPrefix,
          });
      }
      for (const otherPrefix of new Set(other.settings.extraPrefixes)) {
        const match = read(otherPrefix);
        if (
          range.family === match.family &&
          range.first === match.first &&
          range.last === match.last
        )
          warnings.push({
            kind: "shared",
            prefix,
            zone: other.name,
            otherPrefix,
          });
      }
    }
  }
  return warnings;
}
