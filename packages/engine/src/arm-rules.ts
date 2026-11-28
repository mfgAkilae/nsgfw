import type { ManagedNsg, NsgRule, PortRange } from "./types.js";

function armSide(rule: NsgRule, side: "source" | "destination") {
  const partition =
    "sourcePartition" in rule
      ? side === "source"
        ? rule.sourcePartition
        : rule.destinationPartition
      : undefined;
  const values = [...new Set(rule[side])].sort();
  if (!values.length)
    throw new Error("Empty " + side + " selector in " + rule.name);
  if (partition?.[0] === "asg")
    return {
      [side + "ApplicationSecurityGroups"]: values.map((id) => ({ id })),
    };
  return values.length === 1
    ? { [side + "AddressPrefix"]: values[0] }
    : { [side + "AddressPrefixes"]: values };
}
function rangeText(range: PortRange) {
  return range.from === range.to
    ? String(range.from)
    : String(range.from) + "-" + String(range.to);
}

/** The whole-NSG ARM and Terraform writers share one augmented-rule representation. */
export function armSecurityRules(nsg: ManagedNsg) {
  const names = new Set<string>();
  return (["inbound", "outbound"] as const).flatMap((direction) => {
    const rows = [...nsg[direction]].sort((a, b) => a.priority - b.priority);
    return rows.map((rule, index) => {
      const name = rule.name.toLowerCase();
      if (names.has(name) || rows[index - 1]?.priority === rule.priority)
        throw new Error(
          "Ambiguous NSG rule identity or priority in " + nsg.managedNsgId,
        );
      names.add(name);
      const match = rule.destinationPorts;
      const ports =
        match === "*"
          ? ["*"]
          : ("from" in match
              ? [match]
              : [...match].sort((a, b) => a.from - b.from || a.to - b.to)
            ).map(rangeText);
      if (!ports.length)
        throw new Error("Empty destination port set in " + rule.name);
      return {
        name: rule.name,
        properties: {
          priority: rule.priority,
          direction: direction === "inbound" ? "Inbound" : "Outbound",
          access: rule.access === "allow" ? "Allow" : "Deny",
          protocol: rule.protocol,
          sourcePortRange: rule.sourcePorts,
          ...armSide(rule, "source"),
          ...armSide(rule, "destination"),
          ...(ports.length === 1
            ? { destinationPortRange: ports[0] }
            : { destinationPortRanges: ports }),
          ...("description" in rule && { description: rule.description }),
        },
      };
    });
  });
}
