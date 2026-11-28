import type { Zone } from "@nsgfw/model";
import type { FrameRule, NsgRule, RulePlacement } from "./types.js";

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

function ranked(rules: RulePlacement[], zone: Zone) {
  // First translation into an empty Rules band (design step 8).
  // #52 adds names, previous-Version priority retention and Azure limits.
  const lower = 119;
  const upper = 4080;
  if (rules.length >= upper - lower) {
    throw new RangeError(
      `Rules exceed the priority band on ${zone.managedNsgId}`,
    );
  }
  return rules.map((rule, index) => ({
    ...rule,
    priority: Math.round(
      lower + ((index + 1) * (upper - lower)) / (rules.length + 1),
    ),
  }));
}

export function frame(
  zone: Zone,
  prefixes: readonly string[],
  gateway: boolean,
  internal: readonly string[],
  inbound: RulePlacement[],
  outbound: RulePlacement[],
) {
  const any = ["*"];
  if (Object.values(zone.settings.inheritedDefaults).some(Boolean)) {
    throw new RangeError(
      `Inherited defaults are not supported yet on ${zone.managedNsgId}`,
    );
  }
  const incoming: NsgRule[] = [
    fixed(
      "nsgfw-platform-lb",
      100,
      "platformException",
      ["AzureLoadBalancer"],
      any,
    ),
    ...ranked(inbound, zone),
    fixed(
      "nsgfw-intrazone-in-v4",
      4080,
      "intraZoneDefault",
      prefixes,
      prefixes,
    ),
  ];
  const outgoing: NsgRule[] = [
    ...ranked(outbound, zone),
    fixed(
      "nsgfw-intrazone-out-v4",
      4080,
      "intraZoneDefault",
      prefixes,
      prefixes,
    ),
  ];
  incoming.push(fixed("nsgfw-denyall-in", 4096, "denyAll", any, any));

  if (!gateway) {
    if (zone.settings.egressPosture === "destination-enforced") {
      for (const family of [4, 6] as const) {
        const destinations = internal.filter(
          (p) => p.includes(":") === (family === 6),
        );
        if (destinations.length)
          outgoing.push(
            fixed(
              family === 4
                ? "nsgfw-egress-internal-v4"
                : "nsgfw-egress-internal-v6",
              family === 4 ? 4094 : 4095,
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
