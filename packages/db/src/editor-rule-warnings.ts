import { ruleBaseSchema, type Rule, type RuleBase } from "@nsgfw/model";
import {
  resolveCoverage,
  ruleWarnings,
  translateWithDiagnostics,
  type PlacementInventory,
} from "@nsgfw/engine";
import type { Kysely } from "kysely";
import type { Database } from "./index.js";
import { instanceSettings } from "./admin-settings.js";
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
  return {
    warningInputs: {
      base,
      inventory,
      ruleId: rule.id,
      managementPorts,
      fanOutThreshold,
      costVisible,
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
}: NonNullable<
  Awaited<ReturnType<typeof readEditorWarningInputs>>["warningInputs"]
>) {
  try {
    const { ruleCosts } = translateWithDiagnostics(base, inventory);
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
    return {
      status: 200,
      body: {
        cost: costVisible
          ? {
              managedNsgCount: cost.managedNsgCount,
              nsgRuleCount: cost.nsgRuleCount,
            }
          : null,
        warnings,
      },
    } as const;
  } catch {
    // Translation diagnostics may identify unrelated Rules or Azure resources.
    return { status: 422 } as const;
  }
}
