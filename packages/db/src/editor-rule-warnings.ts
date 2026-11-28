import {
  ruleBaseSchema,
  type Rule,
  type RuleBase,
  type ZoneSecurityLayers,
} from "@nsgfw/model";
import {
  resolveCoverage,
  ruleWarnings,
  securityLayerWarnings,
  translateWithDiagnostics,
  type PlacementInventory,
} from "@nsgfw/engine";
import type { Kysely } from "kysely";
import type { Database } from "./index.js";
import { instanceSettings } from "./admin-settings.js";
import { securityLayersForZones } from "./security-layers.js";
import type { CoverageAccess } from "./coverage-access.js";

export async function readEditorWarningInputs(
  db: Kysely<Database>,
  tenant: string,
  access: CoverageAccess,
  accessContact: string,
  rule: Rule,
  draft: Omit<RuleBase, "internalAddressSpace"> & {
    internalAddressSpace: readonly string[] | undefined;
  },
  inventory: PlacementInventory,
) {
  const parsed = ruleBaseSchema.safeParse(draft);
  if (!parsed.success) return { status: 422 } as const;
  const base = parsed.data;
  let costVisible = true;
  if (!access.instance) {
    const readable = new Set(
      base.zones.filter(access.canReadZone).map((zone) => zone.id),
    );
    try {
      const members = resolveCoverage(base, inventory).addressMembers(
        [...rule.source, ...rule.destination],
        !rule.enabled,
        true,
      );
      costVisible = members.every(
        (member) =>
          !member.unknownPrefixes &&
          [...member.zones].every((id) => readable.has(id)),
      );
    } catch {
      return { status: 422 } as const;
    }
  }
  const { managementPorts, fanOutThreshold } = await instanceSettings(
    db,
    tenant,
    accessContact,
  );
  const layers = rule.enabled
    ? await securityLayersForZones(
        db,
        tenant,
        base.zones.filter(access.canReadZone),
      )
    : new Map<string, ZoneSecurityLayers>();
  return {
    warningInputs: {
      base,
      inventory,
      ruleId: rule.id,
      managementPorts,
      fanOutThreshold,
      costVisible,
      layers,
    },
  };
}

export function editorRuleWarnings({
  base,
  inventory,
  ruleId,
  managementPorts,
  fanOutThreshold,
  costVisible,
  layers,
}: NonNullable<
  Awaited<ReturnType<typeof readEditorWarningInputs>>["warningInputs"]
>) {
  try {
    const { nsgs, ruleCosts } = translateWithDiagnostics(base, inventory);
    const cost = ruleCosts.find((c) => c.ruleId === ruleId);
    if (!cost) return { status: 422 } as const;
    const warnings = ruleWarnings(base, ruleCosts, {
      managementPorts,
      fanOutThreshold,
    }).filter(
      (w) =>
        w.code !== "unusedObject" &&
        w.params.ruleId === ruleId &&
        (costVisible ||
          (w.code !== "manyManagedNsgs" && w.code !== "writesNothing")),
    );
    const zones = new Map(base.zones.map((zone) => [zone.id, zone]));
    const layerWarnings = nsgs.flatMap((nsg) => {
      const zone = zones.get(nsg.zoneId);
      const facts = layers.get(nsg.zoneId);
      if (!zone || !facts) return [];
      const subnet = zone.subnetId.toLowerCase();
      const avnmEligible =
        !/\/(azurebastionsubnet|azurefirewallsubnet|routeserversubnet|gatewaysubnet)$/i.test(
          subnet,
        ) &&
        !inventory.applicationGatewayV2SubnetIds.some(
          (id) => id.toLowerCase() === subnet,
        ) &&
        !inventory.privateEndpointSubnetIds?.some(
          (id) => id.toLowerCase() === subnet,
        );
      return securityLayerWarnings(nsg, zone, facts, ruleId, avnmEligible);
    });
    return {
      status: 200,
      body: {
        cost: costVisible
          ? {
              managedNsgCount: cost.managedNsgCount,
              nsgRuleCount: cost.nsgRuleCount,
            }
          : null,
        warnings: [...warnings, ...layerWarnings],
      },
    } as const;
  } catch {
    // Translation diagnostics may identify unrelated Rules or Azure resources.
    return { status: 422 } as const;
  }
}
