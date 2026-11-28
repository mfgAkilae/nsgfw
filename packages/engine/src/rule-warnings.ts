import { anyAddress, anyService, type RuleBase } from "@nsgfw/model";

export interface ManagementPort {
  protocol: "tcp" | "udp";
  port: number;
}
export interface WarningSettings {
  managementPorts?: readonly ManagementPort[];
  fanOutThreshold?: number;
}

export interface RuleCost {
  ruleId: string;
  managedNsgCount: number;
  nsgRuleCount: number;
  hasDualStackPlacement?: true;
}

type RuleWarningParams = {
  writesNothing: { ruleId: string };
  icmpOnDualStack: { ruleId: string };
  allowsEverything: { ruleId: string };
  internetManagementPort: { ruleId: string; managementPorts: ManagementPort[] };
  manyManagedNsgs: {
    ruleId: string;
    managedNsgCount: number;
    threshold: number;
  };
  unusedObject: { objectId: string };
};

export type RuleWarning = {
  [Code in keyof RuleWarningParams]: {
    code: Code;
    severity: "warning";
    params: RuleWarningParams[Code];
  };
}[keyof RuleWarningParams];

const defaultPorts: ManagementPort[] = [22, 3389, 5985, 5986].map((port) => ({
  protocol: "tcp",
  port,
}));
export const defaultWarningSettings = {
  managementPorts: defaultPorts,
  fanOutThreshold: 100,
} as const;

function reachable(
  roots: Iterable<string>,
  edges: ReadonlyMap<string, readonly string[]>,
) {
  const visited = new Set<string>();
  const stack = [...roots];
  for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
    if (visited.has(id)) continue;
    visited.add(id);
    for (const next of edges.get(id) ?? []) stack.push(next);
  }
  return visited;
}

/** Use the costs from translateWithDiagnostics for the same validated Rule base. */
export function ruleWarnings(
  base: RuleBase,
  ruleCosts: readonly RuleCost[],
  settings: WarningSettings = {},
): RuleWarning[] {
  const ports = settings.managementPorts ?? defaultPorts;
  const threshold =
    settings.fanOutThreshold ?? defaultWarningSettings.fanOutThreshold;
  const costs = new Map(ruleCosts.map((cost) => [cost.ruleId, cost]));
  const children = new Map<string, readonly string[]>();
  const parents = new Map<string, string[]>();
  for (const group of [...base.addresses, ...base.serviceGroups]) {
    if (!("members" in group)) continue;
    children.set(group.id, group.members);
    for (const member of group.members) {
      const groups = parents.get(member);
      if (groups) groups.push(group.id);
      else parents.set(member, [group.id]);
    }
  }
  const allAddresses = reachable([anyAddress.id], parents);
  const allServices = reachable([anyService.id], parents);
  const icmp = reachable(
    base.services
      .filter((service) => service.protocol === "icmp")
      .map((service) => service.id),
    parents,
  );
  const internet = reachable(
    [
      anyAddress.id,
      ...base.addresses
        .filter(
          (object) =>
            (object.kind === "cidr" && object.prefix.endsWith("/0")) ||
            (object.kind === "serviceTag" &&
              object.tag.toLowerCase() === "internet"),
        )
        .map((object) => object.id),
    ],
    parents,
  );
  const management = ports.map((port) => {
    const services = base.services.filter(
      (s) =>
        s.protocol === port.protocol &&
        "ports" in s &&
        s.ports.from <= port.port &&
        port.port <= s.ports.to,
    );
    return {
      port,
      selectors: reachable(
        [anyService.id, ...services.map((s) => s.id)],
        parents,
      ),
    };
  });

  const warnings: RuleWarning[] = [];
  const selected = new Set<string>();
  for (const rule of base.rules) {
    const ruleId = rule.id;
    for (const id of [...rule.source, ...rule.destination, ...rule.service])
      selected.add(id);
    const cost = costs.get(ruleId);
    if (cost?.hasDualStackPlacement && rule.service.some((id) => icmp.has(id)))
      warnings.push({
        code: "icmpOnDualStack",
        severity: "warning",
        params: { ruleId },
      });
    if (rule.enabled && cost?.nsgRuleCount === 0)
      warnings.push({
        code: "writesNothing",
        severity: "warning",
        params: { ruleId },
      });
    if (rule.action === "allow") {
      if (
        rule.source.some((id) => allAddresses.has(id)) &&
        rule.destination.some((id) => allAddresses.has(id)) &&
        rule.service.some((id) => allServices.has(id))
      )
        warnings.push({
          code: "allowsEverything",
          severity: "warning",
          params: { ruleId },
        });
      if (rule.source.some((id) => internet.has(id))) {
        const matches = management
          .filter(({ selectors }) =>
            rule.service.some((id) => selectors.has(id)),
          )
          .map(({ port }) => port);
        if (matches.length)
          warnings.push({
            code: "internetManagementPort",
            severity: "warning",
            params: { ruleId, managementPorts: matches },
          });
      }
    }
    if (cost && cost.managedNsgCount > threshold)
      warnings.push({
        code: "manyManagedNsgs",
        severity: "warning",
        params: { ruleId, managedNsgCount: cost.managedNsgCount, threshold },
      });
  }
  const used = reachable(selected, children);
  for (const object of [
    ...base.addresses,
    ...base.services,
    ...base.serviceGroups,
  ]) {
    if (!used.has(object.id))
      warnings.push({
        code: "unusedObject",
        severity: "warning",
        params: { objectId: object.id },
      });
  }
  return warnings;
}
