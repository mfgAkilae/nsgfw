import ipaddr from "ipaddr.js";
import type { LayerRule, Zone, ZoneSecurityLayers } from "@nsgfw/model";
import { hasPolicyOverlap, type PolicyRow } from "./flow-space.js";
import type { Direction, ManagedNsg, ServiceMatch } from "./types.js";

type Layer = "avnm" | "nic";

export interface SecurityLayerWarning {
  code: "blockedBySecurityLayer" | "bypassedBySecurityLayer";
  severity: "medium" | "high";
  params: {
    ruleId: string;
    zoneName: string;
    direction: Direction;
    layer: Layer;
    layerRuleName: string;
    layerRuleId: string;
    nicGroupId?: string;
  };
}

function concrete(value: string) {
  return value === "*" || ipaddr.isValid(value) || ipaddr.isValidCIDR(value);
}

function ports(
  values: readonly string[],
): ServiceMatch["destinationPorts"] | undefined {
  if (values.includes("*")) return "*";
  if (!values.length) return;
  const ranges = [];
  for (const value of values) {
    if (!/^\d{1,5}(-\d{1,5})?$/.test(value)) return;
    const [from, to = from] = value.split("-").map(Number);
    if (from === undefined || to === undefined || to < from || to > 65535)
      return;
    ranges.push({ from, to });
  }
  return ranges;
}

function protocol(value: string): ServiceMatch["protocol"] | undefined {
  switch (value.toLowerCase()) {
    case "*":
    case "any":
      return "*";
    case "tcp":
      return "Tcp";
    case "udp":
      return "Udp";
    case "icmp":
      return "Icmp";
    case "esp":
      return "Esp";
    case "ah":
      return "Ah";
  }
}

function layerMatch(row: LayerRule, possible: true): PolicyRow;
function layerMatch(row: LayerRule, possible: false): PolicyRow | undefined;
function layerMatch(row: LayerRule, possible: boolean): PolicyRow | undefined {
  const addresses = (values: LayerRule["sources"]) => {
    const literal = (kind: string) => kind === "prefix" || kind === "azure";
    if (values.some((item) => literal(item.kind) && item.value === "*"))
      return ["*"];
    return values.length &&
      values.every((item) => literal(item.kind) && concrete(item.value))
      ? values.map((item) => item.value)
      : undefined;
  };
  const source = addresses(row.sources);
  const destination = addresses(row.destinations);
  const proto = protocol(row.protocol);
  const sourcePorts = ports(row.sourcePorts);
  const destinationPorts = ports(row.destinationPorts);
  if (
    !possible &&
    (!source || !destination || !proto || !sourcePorts || !destinationPorts)
  )
    return;
  return {
    name: row.name,
    priority: row.priority,
    access: row.action === "Deny" ? "deny" : "allow",
    source: source ?? ["*"],
    destination: destination ?? ["*"],
    protocol: proto ?? "*",
    sourcePorts: sourcePorts ?? "*",
    destinationPorts: destinationPorts ?? "*",
  };
}

function subnetMatch(row: PolicyRow, possible: true): PolicyRow;
function subnetMatch(row: PolicyRow, possible: false): PolicyRow | undefined;
function subnetMatch(
  { sourcePartition, destinationPartition, ...row }: PolicyRow,
  possible: boolean,
): PolicyRow | undefined {
  if (
    row.origin?.kind === "system" &&
    row.origin.element === "platformException" &&
    row.source.length === 1 &&
    row.source[0] === "AzureLoadBalancer"
  )
    // Azure documents the two platform health probe source addresses.
    return { ...row, source: ["168.63.129.16", "fe80::1234:5678:9abc"] };
  const sourceKnown =
    sourcePartition?.[0] !== "asg" && row.source.every(concrete);
  const destinationKnown =
    destinationPartition?.[0] !== "asg" && row.destination.every(concrete);
  if (!possible && (!sourceKnown || !destinationKnown)) return;
  return {
    ...row,
    source: sourceKnown ? row.source : ["*"],
    destination: destinationKnown ? row.destination : ["*"],
  };
}

export function securityLayerWarnings(
  nsg: ManagedNsg,
  zone: Zone,
  layers: ZoneSecurityLayers,
  ruleId: string,
  avnmEligible: boolean,
): SecurityLayerWarning[] {
  const warnings: SecurityLayerWarning[] = [];
  const inspect = (
    layer: Layer,
    rules: readonly LayerRule[],
    direction: Direction,
    nicGroupId?: string,
  ) => {
    const directional = rules.filter((row) => row.direction === direction);
    const subnetRows = nsg[direction].filter(
      (row) => row.origin.kind === "rule" && row.origin.ruleId === ruleId,
    );
    if (!subnetRows.length) return;
    const possible = directional.map((row) => ({
      match: layerMatch(row, true),
      manager: "managerId" in row ? row.managerId : undefined,
    }));
    const earlierSubnet = nsg[direction].map((row) => subnetMatch(row, true));
    for (const [index, layerRule] of directional.entries()) {
      if (layer === "avnm" && (layerRule.defaultRule || "flag" in layerRule))
        continue;
      const action = layerRule.action;
      if (action === "Allow" || (action === "AlwaysAllow" && layer === "nic"))
        continue;
      const match = layerMatch(layerRule, false);
      if (!match) continue;
      const manager =
        "managerId" in layerRule ? layerRule.managerId : undefined;
      const earlierLayer = possible
        .filter(
          (other, i) =>
            i !== index &&
            (other.match.priority <= layerRule.priority ||
              other.manager !== manager),
        )
        .map((other) => other.match);
      const overrides = subnetRows.some((row) => {
        if (row.access !== (action === "Deny" ? "allow" : "deny")) return false;
        const candidate = subnetMatch(row, false);
        return (
          candidate &&
          hasPolicyOverlap(
            candidate,
            match,
            [
              ...earlierSubnet.filter((prior) => prior.priority < row.priority),
              ...earlierLayer,
            ],
            direction,
            zone.prefixes,
            layer === "nic",
          )
        );
      });
      if (overrides)
        warnings.push({
          code:
            action === "Deny"
              ? "blockedBySecurityLayer"
              : "bypassedBySecurityLayer",
          severity: action === "Deny" ? "medium" : "high",
          params: {
            ruleId,
            zoneName: zone.name,
            direction,
            layer,
            layerRuleName: layerRule.name,
            layerRuleId: layerRule.id,
            ...(nicGroupId && { nicGroupId }),
          },
        });
    }
  };
  for (const direction of ["inbound", "outbound"] as const) {
    if (avnmEligible && layers.avnm.status === "complete")
      inspect("avnm", layers.avnm.facts, direction);
    if (layers.nic.status === "complete")
      for (const group of layers.nic.facts.groups)
        if (group.interfaceIds.length)
          inspect("nic", group.rules, direction, group.id);
  }
  return warnings;
}
