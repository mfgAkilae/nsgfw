import type { Zone } from "@nsgfw/model";
import type { FrameRule } from "./types.js";

function fixed(
  name: string,
  priority: number,
  element: FrameRule["origin"]["element"],
  source: readonly string[],
  destination: readonly string[],
): FrameRule {
  return {
    name,
    priority,
    origin: { kind: "system", element },
    access: element === "denyAll" ? "deny" : "allow",
    source,
    destination,
    protocol: "*",
    sourcePorts: "*",
    destinationPorts: "*",
  };
}

export function frame(
  zone: Zone,
  prefixes: readonly string[],
  gateway: boolean,
  internal: readonly string[],
) {
  const any = ["*"];
  const defaults = zone.settings.inheritedDefaults;
  const incoming: FrameRule[] = [
    fixed(
      "nsgfw-platform-lb",
      100,
      "platformException",
      ["AzureLoadBalancer"],
      any,
    ),
  ];
  if (zone.prefixes.some((prefix) => prefix.includes(":")))
    incoming.push(
      fixed(
        "nsgfw-platform-lb-v6",
        101,
        "platformException",
        ["fe80::1234:5678:9abc"],
        any,
      ),
    );

  const outgoing: FrameRule[] = [];
  for (const family of ["v4", "v6"] as const) {
    const own = prefixes.filter(
      (prefix) => prefix.includes(":") === (family === "v6"),
    );
    if (!own.length) continue;
    const priority = family === "v4" ? 4080 : 4081;
    incoming.push(
      fixed(
        `nsgfw-intrazone-in-${family}`,
        priority,
        "intraZoneDefault",
        own,
        own,
      ),
    );
    outgoing.push(
      fixed(
        `nsgfw-intrazone-out-${family}`,
        priority,
        "intraZoneDefault",
        own,
        own,
      ),
    );
  }
  const vnet = ["VirtualNetwork"];
  if (defaults.inboundFromVirtualNetwork)
    incoming.push(
      fixed(
        "nsgfw-inherit-in-vnet",
        4090,
        "inboundFromVirtualNetwork",
        vnet,
        vnet,
      ),
    );
  if (defaults.outboundToVirtualNetwork)
    outgoing.push(
      fixed(
        "nsgfw-inherit-out-vnet",
        4090,
        "outboundToVirtualNetwork",
        vnet,
        vnet,
      ),
    );
  if (defaults.outboundToInternet)
    outgoing.push(
      fixed("nsgfw-inherit-out-internet", 4091, "outboundToInternet", any, [
        "Internet",
      ]),
    );
  incoming.push(fixed("nsgfw-denyall-in", 4096, "denyAll", any, any));

  if (!gateway) {
    if (zone.settings.egressPosture === "destination-enforced") {
      for (const family of ["v4", "v6"] as const) {
        const destinations = internal.filter(
          (p) => p.includes(":") === (family === "v6"),
        );
        if (destinations.length)
          outgoing.push(
            fixed(
              `nsgfw-egress-internal-${family}`,
              family === "v4" ? 4094 : 4095,
              "egressAllow",
              any,
              destinations,
            ),
          );
      }
    }
    outgoing.push(fixed("nsgfw-denyall-out", 4096, "denyAll", any, any));
  }
  return {
    zoneId: zone.id,
    managedNsgId: zone.managedNsgId,
    inbound: incoming,
    outbound: outgoing,
  };
}
