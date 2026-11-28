import type { ServiceObject } from "@nsgfw/model";
import type { resolveCoverage, AddressSide } from "../coverage.js";
import { addressRange, coveredBy } from "../prefixes.js";
import type { ServiceMatch } from "../types.js";

type Match = ReturnType<ReturnType<typeof resolveCoverage>["match"]>;

function values(side: AddressSide) {
  return side.any ? ["*"] : [...side.prefixes, ...side.serviceTags];
}

// Each inner array is a conjunction. Without tag expansion, tag/prefix
// and tag/tag intersections must be kept as symbolic constraints.
function addresses(a: AddressSide, b: AddressSide) {
  const result: string[][] = [];
  const tags = new Set([...a.serviceTags, ...b.serviceTags]);
  for (const x of values(a))
    for (const y of values(b)) {
      if (x === "*" || x === y) result.push([y]);
      else if (y === "*") result.push([x]);
      else if (tags.has(x) || tags.has(y)) result.push([x, y]);
      else {
        const left = addressRange(x);
        const right = addressRange(y);
        if (coveredBy(left, [right])) result.push([x]);
        else if (coveredBy(right, [left])) result.push([y]);
      }
    }
  return result;
}

const protocols = {
  tcp: "Tcp",
  udp: "Udp",
  icmp: "Icmp",
  esp: "Esp",
  ah: "Ah",
} as const;
function service(x: ServiceObject, y: ServiceObject): ServiceMatch | undefined {
  if (x.kind === "anyService") {
    if (y.kind === "anyService")
      return { protocol: "*", destinationPorts: "*" };
    return {
      protocol: protocols[y.protocol],
      destinationPorts: "ports" in y ? y.ports : "*",
    };
  }
  if (y.kind === "anyService") return service(y, x);
  if (x.protocol !== y.protocol) return;
  const protocol = protocols[x.protocol];
  if (!("ports" in x) || !("ports" in y))
    return { protocol, destinationPorts: "*" };
  const from = Math.max(x.ports.from, y.ports.from);
  const to = Math.min(x.ports.to, y.ports.to);
  if (from <= to) return { protocol, destinationPorts: { from, to } };
}

export function intersection(left: Match, right: Match) {
  const services = left.services.flatMap((x) =>
    right.services.flatMap((y) => service(x, y) ?? []),
  );
  if (!services.length) return;
  const source = addresses(left.source, right.source);
  if (!source.length) return;
  const destination = addresses(left.destination, right.destination);
  if (destination.length) return { source, destination, services };
}
