import { ruleBaseSchema, type Rule, type RuleBase } from "@nsgfw/model";
import { hasRole, scopePath } from "@nsgfw/model/access";
import {
  resolveCoverage,
  ruleWarnings,
  translateWithDiagnostics,
  type PlacementInventory,
} from "@nsgfw/engine";
import type { Kysely } from "kysely";
import type { Database } from "./index.js";
import { instanceSettings } from "./admin-settings.js";
import { scopeNodes, sessionGrants, type AccessActor } from "./access.js";

export async function readEditorWarningInputs(
  db: Kysely<Database>,
  author: AccessActor & { tenant: string },
  accessContact: string,
  rule: Rule,
  draft: Omit<RuleBase, "internalAddressSpace"> & {
    internalAddressSpace: readonly string[] | undefined;
  },
  inventory: PlacementInventory,
  ownEdit: boolean,
) {
  const grants = await sessionGrants(db, author.tenant, author);
  if (!hasRole(grants, "viewer")) return { status: 404 } as const;
  const instanceReader = hasRole(grants, "viewer", ["instance"]);
  const parsed = ruleBaseSchema.safeParse(draft);
  if (!parsed.success)
    return { status: instanceReader || ownEdit ? 422 : 404 } as const;
  const base = parsed.data;
  let costVisible = true;
  if (!instanceReader) {
    const nodes = await scopeNodes(db, author.tenant);
    // New Zones inherit their VNet's Scope until publication creates their own.
    const readable = new Set(
      base.zones
        .filter((zone) => {
          let path = scopePath(nodes, "zone:" + zone.id);
          if (!path.length) {
            path = scopePath(nodes, "vnet:" + zone.vnetId.toLowerCase());
            if (!path.includes("environment:" + zone.environmentId))
              return false;
          }
          return hasRole(grants, "viewer", path);
        })
        .map((zone) => zone.id),
    );
    let covered: Set<string>;
    try {
      covered = new Set(
        resolveCoverage(base, inventory)
          .addressMembers([...rule.source, ...rule.destination], !rule.enabled)
          .flatMap((member) => [...member.zones]),
      );
    } catch {
      return { status: ownEdit ? 422 : 404 } as const;
    }
    if (!ownEdit && ![...covered].some((id) => readable.has(id)))
      return { status: 404 } as const;
    costVisible = [...covered].every((id) => readable.has(id));
  }
  const { managementPorts, fanOutThreshold } = await instanceSettings(
    db,
    author.tenant,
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
