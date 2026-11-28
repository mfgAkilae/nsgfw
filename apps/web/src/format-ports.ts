import type { PolicyRow } from "@nsgfw/engine";

export function formatPorts(ports: PolicyRow["destinationPorts"]) {
  if (ports === "*") return "*";
  return ("from" in ports ? [ports] : ports)
    .map((p) => (p.from === p.to ? String(p.from) : [p.from, p.to].join("–")))
    .join(", ");
}
