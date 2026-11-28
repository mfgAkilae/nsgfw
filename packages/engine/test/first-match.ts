import ipaddr from "ipaddr.js";
import type { NsgRule } from "../src/index.js";

interface Packet {
  source: string;
  destination: string;
  port: number;
}

// These tag facts are specific to the worked estate. Inspect the emitted rows
// independently of the engine's containment and overlap tests.
const tagFacts: Record<string, string[]> = {
  AzureLoadBalancer: ["168.63.129.16"],
  VirtualNetwork: ["10.1.0.0/16"],
  Internet: ["203.0.113.1"],
  "Storage.WestEurope": ["203.0.113.9"],
};

function matches(side: readonly string[], ip: string) {
  const address = ipaddr.parse(ip);
  return side
    .flatMap((value) => tagFacts[value] ?? [value])
    .some((value) => {
      if (value === "*" || value === ip) return true;
      if (!value.includes("/")) return false;
      const [network, bits] = ipaddr.parseCIDR(value);
      return network.kind() === address.kind() && address.match(network, bits);
    });
}

export function firstMatch<
  T extends Pick<
    NsgRule,
    "source" | "destination" | "protocol" | "destinationPorts"
  >,
>(rows: readonly T[], { source, destination, port }: Packet) {
  return rows.find((row) => {
    const ports = row.destinationPorts;
    return (
      matches(row.source, source) &&
      matches(row.destination, destination) &&
      (row.protocol === "*" || row.protocol === "Tcp") &&
      (ports === "*" ||
        ("from" in ports ? [ports] : ports).some(
          (range) => range.from <= port && port <= range.to,
        ))
    );
  });
}
